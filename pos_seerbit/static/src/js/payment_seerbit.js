/** @odoo-module **/

import { PaymentInterface } from "@point_of_sale/app/payment/payment_interface";
import { _t } from "@web/core/l10n/translation";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import FirebaseInit from "./firebase_init";
import FirebaseListener from "./firebase_listener";

function initializeSeerbitFirebase(orm) {
    FirebaseInit.initializeFirebase(orm)
        .then((success) => {
            if (!success) {
                console.warn(
                    "Firestore initialization failed for Seerbit payments. Status:",
                    FirebaseInit.getFirebaseStatus()
                );
            }
        })
        .catch((error) => {
            console.error("Firestore initialization error:", error);
        });
}

export default class SeerbitPayment extends PaymentInterface {
    setup() {
        super.setup(...arguments);
        this.seerbit_polling = null;
        this.seerbit_was_cancelled = false;
        this.supports_reversals = false;
        initializeSeerbitFirebase(this.env.services.orm);
    }

    // Ensure both Odoo core (snake_case) and Owl (camelCase) work:
    async send_payment_request(uuid) {
        return this.sendPaymentRequest(uuid);
    }

    async send_payment_cancel(order, uuid) {
        return this.sendPaymentCancel(order, uuid);
    }

    async send_force_done(line) {
        return this.sendForceDone(line);
    }

    async sendPaymentRequest(uuid) {
        if (super.sendPaymentRequest) {
            super.sendPaymentRequest(uuid);
        } else if (super.send_payment_request) {
            super.send_payment_request(uuid);
        }
        const order = this.pos.get_order ? this.pos.get_order() : (this.pos.getOrder ? this.pos.getOrder() : null);
        const lines = order?.payment_ids || order?.paymentlines || [];
        const paymentLine =
            (uuid && lines.find?.((l) => l.uuid === uuid)) ||
            (order ? (order.get_selected_paymentline ? order.get_selected_paymentline() : (order.getSelectedPaymentline ? order.getSelectedPaymentline() : order.selected_paymentline)) : null);
        if (!paymentLine) {
            return false;
        }
        const amount = paymentLine.get_amount ? paymentLine.get_amount() : (paymentLine.getAmount ? paymentLine.getAmount() : paymentLine.amount || 0);
        if (amount < 0.01) {
            await this.env.services.dialog.add(AlertDialog, {
                title: _t("Amount Error"),
                body: _t("Cannot process transactions with invalid amount."),
            });
            return false;
        }
        if (paymentLine.set_payment_status) {
            paymentLine.set_payment_status("waitingSeerbit");
        } else if (paymentLine.setPaymentStatus) {
            paymentLine.setPaymentStatus("waitingSeerbit");
        }
        return this._send_seerbit_payment_request_to_firestore(paymentLine);
    }

    async sendPaymentCancel(order, uuid) {
        if (super.sendPaymentCancel) {
            super.sendPaymentCancel(order, uuid);
        } else if (super.send_payment_cancel) {
            super.send_payment_cancel(order, uuid);
        }
        this.seerbit_was_cancelled = true;
        this._reset_seerbit_state();
        return true;
    }

    _seerbit_pay_data(paymentLine) {
        const order = this.pos.get_order ? this.pos.get_order() : (this.pos.getOrder ? this.pos.getOrder() : null);
        const paymentMethod = this.payment_method_id;
        const now = new Date();
        const day = String(now.getDate()).padStart(2, "0");
        const month = String(now.getMonth() + 1).padStart(2, "0");
        const year = now.getFullYear();
        const hour = String(now.getHours()).padStart(2, "0");
        const minute = String(now.getMinutes()).padStart(2, "0");
        const receivedDateTime = `${day}/${month}/${year} ${hour}:${minute}`;
        const metadata = JSON.stringify({
            created_by: "odoo_pos_seerbit",
            created_time: now.toISOString(),
            order_id: order?.uuid || order?.id,
            pos_config_id: this.pos.config?.id,
            user_id: this.pos.user?.id,
        });
        const lineAmt = paymentLine ? (paymentLine.get_amount ? paymentLine.get_amount() : (paymentLine.getAmount ? paymentLine.getAmount() : paymentLine.amount || 0)) : 0;
        return {
            id: order?.uuid || order?.id,
            posid: paymentMethod?.seerbit_terminal_id || "",
            merchantid: "",
            metadata: metadata,
            transactionValue: lineAmt?.toFixed(2),
            status: "open",
            transactionTime: "",
            sessionId: "",
            receivedDateTime: receivedDateTime,
            transactionRef: "",
            pubkey: paymentMethod?.seerbit_public_key || "",
        };
    }

    _send_seerbit_payment_request_to_firestore(paymentLine) {
        let payload;
        try {
            payload = this._seerbit_pay_data(paymentLine);
        } catch (error) {
            console.error("Error creating payment payload:", error);
            return Promise.reject(error);
        }
        if (!paymentLine.payment_method_id?.id) {
            return false;
        }

        return this.env.services.orm
            .call(
                "pos.payment.method",
                "send_seerbit_payment_request",
                [[paymentLine.payment_method_id.id], payload],
                {}
            )
            .then(() => {
                localStorage.setItem("pending_transaction", JSON.stringify(payload));
                FirebaseListener.listenForReconciliation(payload.id, this.env);
                return this._seerbit_start_get_status_polling(paymentLine);
            })
            .catch(async (error) => {
                console.error("Payment request failed:", error);
                if (paymentLine?.set_payment_status) {
                    paymentLine.set_payment_status("waitingSeerbit");
                } else if (paymentLine?.setPaymentStatus) {
                    paymentLine.setPaymentStatus("waitingSeerbit");
                }
                await this.env.services.dialog.add(AlertDialog, {
                    title: _t("Seerbit Warning"),
                    body: _t("Could not send payment request. You can force confirm if payment was made."),
                });
                return false;
            });
    }

    _seerbit_start_get_status_polling(paymentLine) {
        const self = this;
        return new Promise((resolve, reject) => {
            clearInterval(self.seerbit_polling);
            self._seerbit_poll_for_response(paymentLine, resolve, reject);
            self.seerbit_polling = setInterval(() => {
                self._seerbit_poll_for_response(paymentLine, resolve, reject);
            }, 3500);
        }).finally(() => {
            self._reset_seerbit_state();
        });
    }

    async _seerbit_poll_for_response(paymentLine, resolve, reject) {
        if (this.seerbit_was_cancelled) {
            if (paymentLine?.set_payment_status) {
                paymentLine.set_payment_status("retry");
            } else if (paymentLine?.setPaymentStatus) {
                paymentLine.setPaymentStatus("retry");
            }
            this._reset_seerbit_state();
            return reject();
        }

        const order = this.pos.get_order ? this.pos.get_order() : (this.pos.getOrder ? this.pos.getOrder() : null);
        const selLine = order ? (order.get_selected_paymentline ? order.get_selected_paymentline() : (order.getSelectedPaymentline ? order.getSelectedPaymentline() : order.selected_paymentline)) : null;
        if (!order || !selLine) {
            return;
        }

        try {
            const completedTransaction = localStorage.getItem("completed_transaction");
            if (!completedTransaction) {
                return;
            }

            const transactionData = JSON.parse(completedTransaction);
            const pendingTransaction = JSON.parse(localStorage.getItem("pending_transaction") || "{}");
            if (pendingTransaction && pendingTransaction.id !== transactionData.id) {
                console.warn("Transaction ID mismatch, ignoring stale transaction");
                localStorage.removeItem("completed_transaction");
                return;
            }

            if (paymentLine?.set_payment_status) {
                paymentLine.set_payment_status("done");
            } else if (paymentLine?.setPaymentStatus) {
                paymentLine.setPaymentStatus("done");
            }
            const transactionId =
                transactionData?.sessionId || transactionData?.transactionRef || transactionData.id;
            const receiptText = "Transaction ID: " + transactionId;
            if (paymentLine.set_receipt_info) {
                paymentLine.set_receipt_info(receiptText);
            } else if (paymentLine.setReceiptInfo) {
                paymentLine.setReceiptInfo(receiptText);
            } else {
                paymentLine.ticket = (paymentLine.ticket || "") + receiptText;
            }
            paymentLine.transaction_id = transactionId;
            paymentLine.card_type = "Seerbit";
            paymentLine.cardholder_name = "Seerbit Payment";

            this.env.services.dialog.add(AlertDialog, {
                title: _t("Payment Successful"),
                body: _t("Payment has been successfully processed."),
            });

            resolve(true);
        } catch (error) {
            console.error("Error processing payment response:", error);
            this._reset_seerbit_state();

            if (paymentLine) {
                if (paymentLine.set_payment_status) {
                    paymentLine.set_payment_status("errorSeerbit");
                } else if (paymentLine.setPaymentStatus) {
                    paymentLine.setPaymentStatus("errorSeerbit");
                }
            }

            this.env.services.dialog.add(AlertDialog, {
                title: _t("Payment Error"),
                body: _t("An error occurred while processing your payment. Please try again."),
            });

            reject();
        }
    }

    _reset_seerbit_state() {
        clearInterval(this.seerbit_polling);
        this.seerbit_polling = null;
        this.seerbit_was_cancelled = false;
        localStorage.removeItem("pending_transaction");
        localStorage.removeItem("completed_transaction");
        if (this.pos) {
            this.pos.paymentTerminalInProgress = false;
        }
    }

    async sendForceDone(line) {
        if (line && line.payment_method_id && line.payment_method_id.use_payment_terminal === "seerbit") {
            if (line.set_payment_status) {
                line.set_payment_status("done");
            } else if (line.setPaymentStatus) {
                line.setPaymentStatus("done");
            }
            const receiptText = "Transaction ID: " + (line.pos_order_id?.uuid || "").toString();
            if (line.set_receipt_info) {
                line.set_receipt_info(receiptText);
            } else if (line.setReceiptInfo) {
                line.setReceiptInfo(receiptText);
            } else {
                line.ticket = (line.ticket || "") + receiptText;
            }
            this._reset_seerbit_state();
            await this.env.services.dialog.add(AlertDialog, {
                title: "Seerbit Payment",
                body: "Payment forcibly confirmed as done.",
            });
            this.pos.paymentTerminalInProgress = false;
        }
    }

    close() {
        this.seerbit_was_cancelled = true;
        this._reset_seerbit_state();
    }
}
