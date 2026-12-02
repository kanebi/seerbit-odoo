/** @odoo-module **/

import { Component, useState, onMounted, onWillUnmount } from "@odoo/owl";
import { usePos } from "@point_of_sale/app/hooks/pos_hook";
import { _t } from "@web/core/l10n/translation";
import { useService } from "@web/core/utils/hooks";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { SeerbitIncomingPaymentsPopup } from "./seerbit_incoming_payments_popup";

export class SeerbitVaPaymentWidget extends Component {
    static template = "pos_seerbit.SeerbitVaPaymentWidget";
    static props = {
        paymentLine: { type: Object, optional: true },
        validateOrder: { type: Function, optional: true },
        "*": true,
    };

    setup() {
        this.pos = usePos();
        this.dialog = useService("dialog");
        this.notification = useService("notification");
        this.orm = useService("orm");
        this.state = useState({
            copied: false,
            loading: false,
            unmatchedCount: 0,
            dynamicVa: null,
            generatingDynamicVa: false,
            error: null,
            remainingSeconds: 0,
            isExpired: false,
        });

        this.countdownInterval = null;

        onMounted(() => {
            if (this.isDynamic) {
                if (this.paymentLine?.seerbit_dynamic_account_number) {
                    this.state.dynamicVa = {
                        account_number: this.paymentLine.seerbit_dynamic_account_number,
                        bank_name: this.paymentLine.seerbit_dynamic_bank_name,
                        account_name: this.paymentLine.seerbit_dynamic_account_name,
                        va_id: this.paymentLine.seerbit_dynamic_va_id,
                        reference: this.paymentLine.seerbit_dynamic_reference,
                        expires_at: this.paymentLine.seerbit_dynamic_expires_at,
                    };
                    this._startCountdownTimer();
                } else if (this.paymentLine?.seerbit_auto_generate && !this.paymentLine?.seerbit_amount_changed) {
                    this.paymentLine.seerbit_auto_generate = false;
                    this.generateDynamicVa();
                }
            } else {
                this._checkPendingPaymentsCount();
            }
        });

        onWillUnmount(() => {
            this._stopCountdownTimer();
        });
    }

    get hasGeneratedDynamicVa() {
        if (!this.isDynamic) {
            return true;
        }
        return Boolean(this.state.dynamicVa?.account_number || this.paymentLine?.seerbit_dynamic_account_number);
    }

    async generateDynamicVa() {
        const amount = this.paymentLine ? (this.paymentLine.get_amount ? this.paymentLine.get_amount() : (this.paymentLine.getAmount ? this.paymentLine.getAmount() : this.paymentLine.amount || 0)) : 0;
        if (amount <= 1.0) {
            this.dialog.add(AlertDialog, {
                title: _t("Amount Too Low"),
                body: _t("Transfer payment amount must be greater than 1.00. Please enter a valid amount before generating bank account."),
            });
            return;
        }
        const previousAmount = this.paymentLine?.seerbit_dynamic_amount;
        const amountChanged = previousAmount && Math.abs(parseFloat(previousAmount) - parseFloat(amount)) > 0.01;

        if (this.state.isExpired || amountChanged || !this.paymentLine?.seerbit_dynamic_account_number) {
            this.resetDynamicVa();
        }
        await this._initDynamicVa();
    }

    onChangeAmount() {
        if (this.paymentLine) {
            this.paymentLine.seerbit_amount_changed = true;
            this.paymentLine.seerbit_auto_generate = false;
            if (typeof this.paymentLine.set_amount === "function") {
                this.paymentLine.set_amount(0);
            } else if (typeof this.paymentLine.setAmount === "function") {
                this.paymentLine.setAmount(0);
            } else {
                this.paymentLine.amount = 0;
            }
        }
        this.resetDynamicVa();
    }

    resetDynamicVa() {
        this._stopCountdownTimer();
        this.state.dynamicVa = null;
        this.state.error = null;
        this.state.remainingSeconds = 0;
        this.state.isExpired = false;
        if (this.paymentLine) {
            this.paymentLine.seerbit_dynamic_account_number = null;
            this.paymentLine.seerbit_dynamic_bank_name = null;
            this.paymentLine.seerbit_dynamic_account_name = null;
            this.paymentLine.seerbit_dynamic_va_id = null;
            this.paymentLine.seerbit_dynamic_reference = null;
            this.paymentLine.seerbit_dynamic_expires_at = null;
            this.paymentLine.seerbit_dynamic_amount = null;
        }
    }

    _startCountdownTimer() {
        this._stopCountdownTimer();
        const expiresAt = this.state.dynamicVa?.expires_at || this.paymentLine?.seerbit_dynamic_expires_at;
        if (!expiresAt) return;

        const updateTimer = () => {
            const now = Date.now();
            const diffMs = expiresAt - now;
            const diffSec = Math.max(0, Math.floor(diffMs / 1000));
            this.state.remainingSeconds = diffSec;
            this.state.isExpired = diffSec <= 0;

            if (diffSec <= 0) {
                this._stopCountdownTimer();
            }
        };

        updateTimer();
        this.countdownInterval = setInterval(updateTimer, 1000);
    }

    _stopCountdownTimer() {
        if (this.countdownInterval) {
            clearInterval(this.countdownInterval);
            this.countdownInterval = null;
        }
    }

    get formattedCountdown() {
        const totalSec = this.state.remainingSeconds;
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }

    get paymentLine() {
        return this.props.paymentLine || (this.pos.getOrder ? this.pos.getOrder()?.getSelectedPaymentline?.() : this.pos.get_order()?.get_selected_paymentline());
    }

    get paymentMethod() {
        return this.paymentLine?.payment_method_id;
    }

    get isMatched() {
        if (this.paymentLine?.seerbit_is_partially_matched) {
            return false;
        }
        return Boolean(
            this.paymentLine?.seerbit_is_matched ||
            this.paymentLine?.seerbit_va_transaction_id ||
            this.paymentLine?.seerbit_transaction_ref ||
            this.paymentLine?.payment_status === "done"
        );
    }

    get isDynamic() {
        return this.paymentMethod?.seerbit_transfer_type === 'dynamic';
    }

    get vaId() {
        if (this.isDynamic) {
            return this.state.dynamicVa?.va_id || this.paymentLine?.seerbit_dynamic_va_id;
        }
        const va = this.paymentMethod?.seerbit_va_id;
        return Array.isArray(va) ? va[0] : (typeof va === "object" && va !== null ? va.id : va);
    }

    get accountNumber() {
        if (this.isDynamic) {
            return this.state.dynamicVa?.account_number || this.paymentLine?.seerbit_dynamic_account_number || (this.state.generatingDynamicVa ? "Generating..." : "");
        }
        return this.paymentMethod?.seerbit_va_account_number || "Not Configured";
    }

    get bankName() {
        if (this.isDynamic) {
            return this.state.dynamicVa?.bank_name || this.paymentLine?.seerbit_dynamic_bank_name || "SeerBit Virtual Bank";
        }
        return this.paymentMethod?.seerbit_va_bank_name || "SeerBit Virtual Bank";
    }

    get accountName() {
        if (this.isDynamic) {
            return this.state.dynamicVa?.account_name || this.paymentLine?.seerbit_dynamic_account_name || this.pos?.company?.name || this.pos.config.name;
        }
        return this.paymentMethod?.seerbit_va_name || this.pos?.company?.name || this.pos.config.name;
    }

    async _initDynamicVa() {
        const amount = this.paymentLine ? (this.paymentLine.get_amount ? this.paymentLine.get_amount() : (this.paymentLine.getAmount ? this.paymentLine.getAmount() : this.paymentLine.amount || 0)) : 0;
        const previousAmount = this.paymentLine?.seerbit_dynamic_amount;
        const amountChanged = previousAmount && Math.abs(parseFloat(previousAmount) - parseFloat(amount)) > 0.01;

        if (!amountChanged && this.paymentLine?.seerbit_dynamic_account_number && !this.state.isExpired) {
            this.state.dynamicVa = {
                account_number: this.paymentLine.seerbit_dynamic_account_number,
                bank_name: this.paymentLine.seerbit_dynamic_bank_name,
                account_name: this.paymentLine.seerbit_dynamic_account_name,
                va_id: this.paymentLine.seerbit_dynamic_va_id,
                reference: this.paymentLine.seerbit_dynamic_reference,
                expires_at: this.paymentLine.seerbit_dynamic_expires_at,
            };
            this._startCountdownTimer();
            return;
        }

        this.state.generatingDynamicVa = true;
        this.state.error = null;
        try {
            const order = this.pos.getOrder ? this.pos.getOrder() : this.pos.get_order();
            const orderRef = (order?.pos_reference || order?.name || `ORD_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "");
            const customer = order?.getPartner
                ? order.getPartner()
                : (order?.get_partner ? order.get_partner() : (order?.partner_id || order?.partner));

            const res = await this.orm.call(
                "pos.payment.method",
                "create_dynamic_va_for_pos",
                [[this.paymentMethod.id], orderRef, amount, customer?.name || null, customer?.email || null]
            );

            const expiryMinutes = res.expiry_minutes || 30;
            const expiresAt = Date.now() + expiryMinutes * 60 * 1000;
            res.expires_at = expiresAt;

            this.state.dynamicVa = res;
            if (this.paymentLine) {
                this.paymentLine.seerbit_dynamic_account_number = res.account_number;
                this.paymentLine.seerbit_dynamic_bank_name = res.bank_name;
                this.paymentLine.seerbit_dynamic_account_name = res.account_name;
                this.paymentLine.seerbit_dynamic_va_id = res.va_id;
                this.paymentLine.seerbit_dynamic_reference = res.reference;
                this.paymentLine.seerbit_dynamic_expires_at = expiresAt;
                this.paymentLine.seerbit_dynamic_amount = amount;
                this.paymentLine.seerbit_amount_changed = false;
                this.paymentLine.seerbit_auto_generate = false;
            }
            this._startCountdownTimer();
        } catch (err) {
            console.error("Failed to generate dynamic virtual account:", err);
            const errorMsg =
                err.data?.data?.arguments?.[0] ||
                err.data?.data?.message ||
                (err.data?.message && err.data.message !== "Odoo Server Error" ? err.data.message : null) ||
                err.message ||
                _t("Failed to generate dynamic Virtual Account.");
            this.state.error = errorMsg;
            this.notification.add(this.state.error, { type: "danger" });
        } finally {
            this.state.generatingDynamicVa = false;
        }
    }

    get expectedAmountFormatted() {
        const amount = this.paymentLine ? (this.paymentLine.getAmount ? this.paymentLine.getAmount() : this.paymentLine.amount || 0) : 0;
        return this.env.utils.formatCurrency(amount);
    }

    async copyAccountNumber() {
        try {
            await navigator.clipboard.writeText(this.accountNumber);
            this.state.copied = true;
            setTimeout(() => (this.state.copied = false), 2500);
            this.notification.add(_t("Account number copied!"), { type: "info" });
        } catch (err) {
            console.error("Clipboard copy failed:", err);
        }
    }

    async openIncomingPaymentsModal() {
        const order = this.pos.getOrder ? this.pos.getOrder() : this.pos.get_order();
        let amount = this.paymentLine ? (this.paymentLine.getAmount ? this.paymentLine.getAmount() : this.paymentLine.amount || 0) : 0;
        let balanceRequired = 0;
        if (this.paymentLine?.seerbit_is_partially_matched) {
            const currentDue = order?.get_due
                ? order.get_due()
                : (order?.remainingDue !== undefined ? order.remainingDue : (order?.totalDue !== undefined ? order.totalDue : 0));
            balanceRequired = Math.max(0, currentDue);
            const originalSettled = Number(this.paymentLine.seerbit_matched_amount || 0);
            if (balanceRequired > 0.001) {
                const newAmount = originalSettled + balanceRequired;
                if (this.paymentLine.set_amount) {
                    this.paymentLine.set_amount(newAmount);
                } else if (this.paymentLine.setAmount) {
                    this.paymentLine.setAmount(newAmount);
                } else {
                    this.paymentLine.amount = newAmount;
                }
            }
        }
        this.dialog.add(SeerbitIncomingPaymentsPopup, {
            order: order,
            paymentLine: this.paymentLine,
            vaId: this.vaId,
            accountNumber: this.accountNumber,
            expectedAmount: balanceRequired > 0 ? balanceRequired : amount,
            balanceRequired: balanceRequired,
            isReopeningPartial: Boolean(this.paymentLine?.seerbit_is_partially_matched),
            onPaymentConfirmed: (transaction) => this._onPaymentConfirmed(transaction),
        });
    }

    _onPaymentConfirmed(transaction) {
        this._stopCountdownTimer();
        const line = this.paymentLine;
        if (!line) return;

        line.seerbit_transaction_ref = transaction.reference;
        line.seerbit_payer_name = transaction.payer_name;
        line.seerbit_va_transaction_id = transaction.transaction_id;
        const payAmt = Number(transaction.amount || this.expectedAmount);
        const expected = Number(this.expectedAmount || 0);
        const amountToSettle = expected > 0 ? Math.min(payAmt, expected) : payAmt;
        const overpaymentAmount = expected > 0 ? Math.max(0, payAmt - expected) : 0;

        line.seerbit_matched_amount = payAmt;
        line.seerbit_overpaid_amount = overpaymentAmount;
        if (!line.seerbit_is_partially_matched) {
            line.seerbit_matched_count = 1;
        }
        line.seerbit_is_partially_matched = false;
        line.seerbit_is_matched = true;
        if (amountToSettle > 0 && Math.abs(line.amount - amountToSettle) > 0.001) {
            if (line.set_amount) {
                line.set_amount(amountToSettle);
            } else if (line.setAmount) {
                line.setAmount(amountToSettle);
            } else {
                line.amount = amountToSettle;
            }
        }
        // Populate standard Odoo fields so references show up on orders, payment forms, and reports
        line.transaction_id = transaction.reference;
        line.payment_ref_no = transaction.reference;
        line.cardholder_name = transaction.payer_name || "Bank Transfer";
        line.card_type = "Seerbit VA";
        const refToDisplay = transaction.reference;
        const payerToDisplay = transaction.payer_name || 'N/A';
        if (refToDisplay && (!line.ticket || !line.ticket.includes(refToDisplay))) {
            const receiptText = `\nBank Transfer Ref: ${refToDisplay}\nPayer: ${payerToDisplay}`;
            if (line.set_receipt_info) {
                line.set_receipt_info(receiptText);
            } else if (line.setReceiptInfo) {
                line.setReceiptInfo(receiptText);
            } else {
                line.ticket = (line.ticket || '') + receiptText;
            }
        }
        if (line.set_payment_status) {
            line.set_payment_status("done");
        } else if (line.setPaymentStatus) {
            line.setPaymentStatus("done");
        }

        this.notification.add(
            _t("Payment of %s confirmed from %s!", transaction.amount, transaction.payer_name),
            { type: "success" }
        );

        const order = this.pos.getOrder ? this.pos.getOrder() : this.pos.get_order();
        if (order) {
            const paymentLines = order.get_paymentlines ? order.get_paymentlines() : (order.payment_ids || []);
            const hasOverpayment = Boolean(line?.seerbit_overpaid_amount > 0.01) ||
                paymentLines.some((l) => l.seerbit_overpaid_amount > 0.01) ||
                (overpaymentAmount > 0.01);

            if (hasOverpayment) {
                // Option B: Pause on PaymentScreen for cashier review on overpayment! Do NOT auto-validate.
                this.notification.add(
                    _t("Overpayment detected. Please review payment line and validate manually."),
                    { type: "warning", sticky: true }
                );
                return;
            }

            const isPaid = order.isPaid ? order.isPaid() : (order.is_paid ? order.is_paid() : false);
            const due = order.get_due
                ? order.get_due()
                : (order.remainingDue !== undefined ? order.remainingDue : (order.totalDue !== undefined ? order.totalDue : 0));
            if ((isPaid || due <= 0.01) && due <= 0.01) {
                const validateFn = this.props.validateOrder;
                const posRef = this.pos;
                setTimeout(async () => {
                    try {
                        if (typeof validateFn === "function") {
                            await validateFn();
                        } else if (typeof posRef?.validateOrder === "function") {
                            await posRef.validateOrder();
                        } else if (typeof posRef?._active_payment_screen?.validateOrder === "function") {
                            await posRef._active_payment_screen.validateOrder();
                        }
                    } catch (e) {
                        console.error("Error auto-validating order from widget:", e);
                    }
                }, 100);
            }
        }
    }

    async _checkPendingPaymentsCount() {
        if (!this.vaId) return;
        try {
            const count = await this.orm.call(
                "seerbit.va.transaction",
                "search_count",
                [[
                    ["va_id", "=", this.vaId],
                    ["matching_status", "=", "unmatched"],
                    ["status", "=", "successful"]
                ]]
            );
            this.state.unmatchedCount = count;
        } catch (e) {
            console.debug("Failed to fetch pending VA payment count", e);
        }
    }
}
