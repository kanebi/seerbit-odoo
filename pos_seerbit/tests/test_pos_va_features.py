# -*- coding: utf-8 -*-
import json
from unittest.mock import patch

from odoo import fields
from odoo.exceptions import UserError
from odoo.tests.common import HttpCase, tagged

from .common import SeerbitCommon


@tagged('post_install', '-at_install', 'pos_seerbit')
class TestPosVaFeatures(SeerbitCommon, HttpCase):

    def setUp(self):
        super().setUp()
        # Create a static VA
        self.static_va = self.env['seerbit.virtual.account'].create({
            'name': 'Branch Static VA Tests',
            'company_id': self.company_a.id,
            'va_type': 'pos_static',
            'account_number': '1057329833',
            'bank_name': 'Moniepoint MFB',
            'reference': 'VA_STATIC_FEAT_01',
        })

        # Create a dynamic VA
        self.dynamic_va = self.env['seerbit.virtual.account'].create({
            'name': 'Dynamic VA Tests',
            'company_id': self.company_a.id,
            'va_type': 'pos_dynamic',
            'account_number': '6213873086',
            'bank_name': 'Wema Bank',
            'reference': 'VA_DYNAMIC_FEAT_01',
        })

        # Payment method for static transfer
        self.pm_static = self.env['pos.payment.method'].create({
            'name': 'Seerbit Transfer Static',
            'company_id': self.company_a.id,
            'payment_method_type': 'transfer',
            'seerbit_transfer_type': 'static',
            'seerbit_va_id': self.static_va.id,
            'journal_id': self.journal_a.id,
        })

        # Payment method for dynamic transfer
        self.pm_dynamic = self.env['pos.payment.method'].create({
            'name': 'Seerbit Transfer Dynamic',
            'company_id': self.company_a.id,
            'payment_method_type': 'transfer',
            'seerbit_transfer_type': 'dynamic',
            'journal_id': self.journal_a.id,
        })

        # POS config and session
        self.pos_config = self.env['pos.config'].create({
            'name': 'Features POS Config',
            'company_id': self.company_a.id,
            'payment_method_ids': [(4, self.pm_static.id), (4, self.pm_dynamic.id)],
        })
        self.session = self.env['pos.session'].create({
            'config_id': self.pos_config.id,
            'user_id': self.env.uid,
        })
        self.session.write({'state': 'opened'})

    def _create_pos_order(self, pm, amount=50.0, ref='TEST_REF_001'):
        order = self.env['pos.order'].create({
            'session_id': self.session.id,
            'company_id': self.company_a.id,
            'date_order': fields.Datetime.now(),
            'pos_reference': f'Order {ref}',
            'lines': [(0, 0, {
                'product_id': self.product.id,
                'qty': 1,
                'price_unit': amount,
                'price_subtotal': amount,
                'price_subtotal_incl': amount,
            })],
            'amount_total': amount,
            'amount_tax': 0.0,
            'amount_paid': amount,
            'amount_return': 0.0,
        })
        payment = self.env['pos.payment'].create({
            'pos_order_id': order.id,
            'payment_method_id': pm.id,
            'amount': amount,
            'transaction_id': ref,
            'seerbit_transaction_ref': ref,
        })
        return order, payment

    def test_smart_buttons_action_view_pos_order_and_payment(self):
        """Test action_view_pos_order and action_view_pos_payment return window actions."""
        order, payment = self._create_pos_order(self.pm_static, 50.0, 'SBT_SMART_01')

        tx = self.env['seerbit.va.transaction'].create({
            'name': 'TX_SMART_01',
            'va_id': self.static_va.id,
            'reference': 'SBT_SMART_01',
            'amount': 50.0,
            'payer_name': 'Smart Button User',
            'status': 'successful',
        })

        # When no order or payment linked, methods return None
        self.assertFalse(tx.action_view_pos_order())
        self.assertFalse(tx.action_view_pos_payment())

        # Link order and payment
        tx.write({
            'pos_order_id': order.id,
            'pos_payment_id': payment.id,
        })

        # Order action
        action_order = tx.action_view_pos_order()
        self.assertEqual(action_order['type'], 'ir.actions.act_window')
        self.assertEqual(action_order['res_model'], 'pos.order')
        self.assertEqual(action_order['res_id'], order.id)
        self.assertEqual(action_order['view_mode'], 'form')

        # Payment action
        action_payment = tx.action_view_pos_payment()
        self.assertEqual(action_payment['type'], 'ir.actions.act_window')
        self.assertEqual(action_payment['res_model'], 'pos.payment')
        self.assertEqual(action_payment['res_id'], payment.id)
        self.assertEqual(action_payment['view_mode'], 'form')

    def test_dynamic_va_auto_matched_on_inbound_and_order_save(self):
        """Dynamic VA transfers must be marked as auto_matched and fully populate settlement details."""
        order, payment = self._create_pos_order(self.pm_dynamic, 50.0, 'SBT_DYN_MATCH_01')

        # Register inbound transaction for dynamic VA
        tx = self.env['seerbit.va.transaction'].register_inbound_transaction(
            va=self.dynamic_va,
            reference='SBT_DYN_MATCH_01',
            amount=50.0,
            payer_name='Dynamic Customer',
        )

        # Must be auto_matched because it is dynamic VA
        self.assertEqual(tx.matching_status, 'auto_matched')
        self.assertEqual(tx.pos_order_id, order)
        self.assertEqual(tx.pos_payment_id, payment)
        self.assertEqual(tx.pos_session_id, self.session)
        self.assertEqual(tx.matched_by_user_id, order.user_id)
        self.assertTrue(tx.matched_at)

        # Order and payment must be updated with Seerbit references
        self.assertEqual(order.seerbit_va_transaction_id, tx)
        self.assertEqual(order.seerbit_transaction_ref, 'SBT_DYN_MATCH_01')
        self.assertEqual(order.seerbit_payer_name, 'Dynamic Customer')
        self.assertEqual(order.seerbit_amount_received, 50.0)

        self.assertEqual(payment.seerbit_va_transaction_id, tx)
        self.assertEqual(payment.seerbit_transaction_ref, 'SBT_DYN_MATCH_01')

        # When order completes saved order processing, auto_matched is preserved
        order._process_saved_order(draft=False)
        self.assertEqual(tx.matching_status, 'auto_matched')

    def test_static_va_manual_matching_atomic(self):
        """Cashier manual selection sets manual_matched and locks against double-matching."""
        order, payment = self._create_pos_order(self.pm_static, 50.0, 'SBT_STATIC_MANUAL_01')

        tx = self.env['seerbit.va.transaction'].create({
            'name': 'TX_STATIC_MANUAL',
            'va_id': self.static_va.id,
            'reference': 'SBT_STATIC_MANUAL_01',
            'amount': 50.0,
            'payer_name': 'Manual Payer',
            'status': 'successful',
            'matching_status': 'unmatched',
        })

        # Cashier manually selects the payment in the POS modal
        res = self.env['seerbit.va.transaction'].match_payment_to_pos_order_atomic(
            transaction_id=tx.id,
            pos_order_uuid=order.pos_reference,
            cashier_user_id=self.env.uid,
        )
        self.assertTrue(res['success'])
        self.assertEqual(tx.matching_status, 'manual_matched')
        self.assertEqual(tx.pos_order_ref, order.pos_reference)
        self.assertEqual(tx.matched_by_user_id.id, self.env.uid)

        # Second attempt by another cashier must fail (atomic concurrency lock)
        res_duplicate = self.env['seerbit.va.transaction'].match_payment_to_pos_order_atomic(
            transaction_id=tx.id,
            pos_order_uuid='ANOTHER_ORDER',
        )
        self.assertFalse(res_duplicate['success'])
        self.assertIn('already been matched', res_duplicate['error'])

        # Order validation keeps manual_matched
        order._process_saved_order(draft=False)
        self.assertEqual(tx.matching_status, 'manual_matched')
        self.assertEqual(tx.pos_order_id, order)
        self.assertEqual(tx.pos_payment_id, payment)

    def test_static_va_auto_matched_when_unmatched_at_save(self):
        """If incoming payment on static VA was auto-matched in POS frontend without atomic pick, it becomes auto_matched."""
        order, payment = self._create_pos_order(self.pm_static, 50.0, 'SBT_STATIC_AUTO_01')

        tx = self.env['seerbit.va.transaction'].create({
            'name': 'TX_STATIC_AUTO',
            'va_id': self.static_va.id,
            'reference': 'SBT_STATIC_AUTO_01',
            'amount': 50.0,
            'payer_name': 'Auto Matched Payer',
            'status': 'successful',
            'matching_status': 'unmatched',
        })

        # Payment line has the reference from the bus event
        payment.write({
            'seerbit_va_transaction_id': tx.id,
            'seerbit_transaction_ref': tx.reference,
        })

        # Save order
        order._process_saved_order(draft=False)
        # Because it was unmatched prior to order completion, it becomes auto_matched
        self.assertEqual(tx.matching_status, 'auto_matched')
        self.assertEqual(tx.pos_order_id, order)
        self.assertEqual(tx.pos_payment_id, payment)
        self.assertTrue(tx.matched_at)
        self.assertEqual(tx.matched_by_user_id, order.user_id)

    def test_inbound_transaction_idempotency_and_name_enrichment(self):
        """register_inbound_transaction is idempotent and updates default 'Bank Customer' name."""
        tx1 = self.env['seerbit.va.transaction'].register_inbound_transaction(
            va=self.static_va,
            reference='SBT_IDEM_01',
            amount=100.0,
            payer_name='Bank Customer',
        )
        self.assertEqual(tx1.payer_name, 'Bank Customer')

        # Re-register with same reference but enriched real customer name
        tx2 = self.env['seerbit.va.transaction'].register_inbound_transaction(
            va=self.static_va,
            reference='SBT_IDEM_01',
            amount=100.0,
            payer_name='Emmanuel Kanebi',
        )
        self.assertEqual(tx1.id, tx2.id)
        self.assertEqual(tx1.payer_name, 'Emmanuel Kanebi')

    def test_action_seerbit_va_transaction_default_filter_is_all(self):
        """Action for Inbound Transactions must not have search_default_unmatched active."""
        action = self.env.ref('pos_seerbit.action_seerbit_va_transaction')
        self.assertTrue(action)
        # Context should be empty or not specify search_default_unmatched
        context = action.context or '{}'
        if isinstance(context, str):
            import ast
            try:
                context = ast.literal_eval(context)
            except Exception:
                context = {}
        self.assertNotIn('search_default_unmatched', context)

    def test_webhook_ack_reference_and_status(self):
        """Webhook should return X-Expected-Ack-Reference in ackReference and status processed."""
        payload = {
            'notificationItems': [{
                'notificationRequestItem': {
                    'eventType': 'transaction',
                    'data': {
                        'creditAccountNumber': '1057329833',
                        'amount': 50.0,
                        'reference': 'WH_ACK_REF_TEST_01',
                        'customerName': 'Ack Test Customer',
                        'gatewayCode': '00',
                        'publicKey': 'SB_PUB_TEST_A',
                    }
                }
            }]
        }
        headers = {
            'Content-Type': 'application/json',
            'X-Expected-Ack-Reference': 'EXPECTED_ACK_12345',
        }
        res = self.url_open('/api/seerbit/webhook', data=json.dumps(payload), headers=headers)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data.get('ackReference'), 'EXPECTED_ACK_12345')
        self.assertEqual(data.get('status'), 'processed')

    def test_multiple_transfer_matching_to_single_order(self):
        """Test multiple partial transfer payments matched to a single POS order."""
        order, payment = self._create_pos_order(self.pm_static, 100.0, 'SBT_MULTI_01')

        tx1 = self.env['seerbit.va.transaction'].create({
            'name': 'TX_MULTI_PARTIAL_1',
            'va_id': self.static_va.id,
            'reference': 'SBT_MULTI_01_A',
            'amount': 40.0,
            'payer_name': 'Alice Buyer',
            'status': 'successful',
            'matching_status': 'unmatched',
        })
        tx2 = self.env['seerbit.va.transaction'].create({
            'name': 'TX_MULTI_PARTIAL_2',
            'va_id': self.static_va.id,
            'reference': 'SBT_MULTI_01_B',
            'amount': 60.0,
            'payer_name': 'Bob Buyer',
            'status': 'successful',
            'matching_status': 'unmatched',
        })

        # Match both transactions to the order via atomic matching
        res1 = self.env['seerbit.va.transaction'].match_payment_to_pos_order_atomic(
            transaction_id=tx1.id,
            pos_order_uuid=order.pos_reference,
            cashier_user_id=self.env.uid,
        )
        self.assertTrue(res1['success'])

        res2 = self.env['seerbit.va.transaction'].match_payment_to_pos_order_atomic(
            transaction_id=tx2.id,
            pos_order_uuid=order.pos_reference,
            cashier_user_id=self.env.uid,
        )
        self.assertTrue(res2['success'])

        payment.write({
            'seerbit_transaction_ref': 'SBT_MULTI_01_A, SBT_MULTI_01_B',
        })

        # Process saved order
        order._process_saved_order(draft=False)

        # Both transactions must be linked to order and payment
        self.assertEqual(tx1.pos_order_id, order)
        self.assertEqual(tx1.pos_payment_id, payment)
        self.assertEqual(tx2.pos_order_id, order)
        self.assertEqual(tx2.pos_payment_id, payment)

        # Order seerbit_va_transaction_ids must contain both transactions
        self.assertEqual(len(order.seerbit_va_transaction_ids), 2)
        self.assertIn(tx1, order.seerbit_va_transaction_ids)
        self.assertIn(tx2, order.seerbit_va_transaction_ids)

        # Order totals and references are aggregated
        self.assertEqual(order.seerbit_amount_received, 100.0)
        self.assertIn('SBT_MULTI_01_A', order.seerbit_transaction_ref)
        self.assertIn('SBT_MULTI_01_B', order.seerbit_transaction_ref)
        self.assertIn('Alice Buyer', order.seerbit_payer_name)
        self.assertIn('Bob Buyer', order.seerbit_payer_name)

    def test_overpayment_without_cash_payment_method(self):
        """Test that overpayment in a cashless session adjusts amount_return to 0.0 and does not raise UserError."""
        cashless_config = self.env['pos.config'].create({
            'name': 'Cashless Overpay POS Config',
            'company_id': self.company_a.id,
            'payment_method_ids': [(6, 0, [self.pm_static.id])],
        })
        session = self.env['pos.session'].create({
            'config_id': cashless_config.id,
            'user_id': self.env.uid,
        })
        session.write({'state': 'opened'})
        order, payment = self._create_pos_order(self.pm_static, 43.0, 'SBT_OVERPAY_01')
        order.session_id = session.id

        pos_order_dict = {
            'amount_return': 43.0,
            'lines': [],
            'payment_ids': [[0, 0, {
                'payment_method_id': self.pm_static.id,
                'amount': 86.0,
            }]],
        }

        self.env['pos.order']._process_payment_lines(pos_order_dict, order, session, draft=False)
        self.assertEqual(pos_order_dict['amount_return'], 0.0)

    def test_offline_force_validated_transfer_syncs_cleanly(self):
        """Test that an offline force-validated transfer order syncs cleanly via sync_from_ui when back online."""
        import uuid as py_uuid
        order_uuid = str(py_uuid.uuid4())
        pay_uuid = str(py_uuid.uuid4())
        force_ref = f'OFFLINE_FORCE_{pay_uuid}'
        sync_payload = {
            'uuid': order_uuid,
            'name': f'Order {order_uuid[:8]}',
            'session_id': self.session.id,
            'company_id': self.company_a.id,
            'user_id': self.env.uid,
            'date_order': fields.Datetime.to_string(fields.Datetime.now()),
            'pos_reference': f'Order {order_uuid[:8]}',
            'state': 'paid',
            'amount_total': 75.0,
            'amount_tax': 0.0,
            'amount_paid': 75.0,
            'amount_return': 0.0,
            'lines': [[0, 0, {
                'product_id': self.product.id,
                'qty': 1,
                'price_unit': 75.0,
                'price_subtotal': 75.0,
                'price_subtotal_incl': 75.0,
                'uuid': str(py_uuid.uuid4()),
            }]],
            'payment_ids': [[0, 0, {
                'uuid': pay_uuid,
                'payment_method_id': self.pm_static.id,
                'amount': 75.0,
                'payment_date': fields.Datetime.to_string(fields.Datetime.now()),
                'payment_status': 'done',
                'seerbit_force_validated': True,
                'seerbit_transaction_ref': force_ref,
                'transaction_id': force_ref,
                'payment_ref_no': force_ref,
                'seerbit_payer_name': 'Offline Force Validated',
                'cardholder_name': 'Offline Force Validated',
                'card_type': 'Seerbit VA (Offline)',
                'ticket': f'\nBank Transfer (Offline Force Validated)\nRef: {force_ref}',
            }]],
        }
        res = self.env['pos.order'].with_context(config_id=self.pos_config.id).sync_from_ui([sync_payload])
        synced_order = self.env['pos.order'].search([('uuid', '=', order_uuid)], limit=1)
        self.assertTrue(synced_order.exists())
        self.assertEqual(synced_order.state, 'paid')
        self.assertEqual(len(synced_order.payment_ids), 1)
        self.assertTrue(synced_order.payment_ids.seerbit_force_validated)
        self.assertEqual(synced_order.payment_ids.seerbit_transaction_ref, force_ref)
        self.assertTrue(res)

        # Ensure unconfirmed transfer payment without force flag/ref is still blocked
        unconfirmed_order, _ = self._create_pos_order(self.pm_static, 50.0, ref='')
        unconfirmed_order.payment_ids.write({
            'transaction_id': False,
            'payment_ref_no': False,
            'seerbit_transaction_ref': False,
            'seerbit_force_validated': False,
        })
        with self.assertRaises(UserError):
            unconfirmed_order._process_saved_order(draft=False)

    def test_pos_va_display_window_default_and_settings(self):
        """Test configurable POS VA display window defaults to 1 day (24h) and filters old payments."""
        import datetime

        self.assertEqual(self.company_a.seerbit_pos_va_display_window_days, 1)

        now = fields.Datetime.now()
        Tx = self.env['seerbit.va.transaction']

        recent_tx = Tx.create({
            'va_id': self.static_va.id,
            'reference': 'WIN_RECENT_01',
            'amount': 43.0,
            'payer_name': 'Recent Payer',
            'payment_date': now - datetime.timedelta(hours=2),
            'status': 'successful',
            'matching_status': 'unmatched',
        })
        stale_36h_tx = Tx.create({
            'va_id': self.static_va.id,
            'reference': 'WIN_STALE_36H',
            'amount': 43.0,
            'payer_name': 'Yesterday Payer',
            'payment_date': now - datetime.timedelta(hours=36),
            'status': 'successful',
            'matching_status': 'unmatched',
        })
        stale_6d_tx = Tx.create({
            'va_id': self.static_va.id,
            'reference': 'WIN_STALE_6D',
            'amount': 43.0,
            'payer_name': 'Old Payer',
            'payment_date': now - datetime.timedelta(days=6),
            'status': 'successful',
            'matching_status': 'unmatched',
        })

        # Default 1 day (24h): only recent_tx appears in Till tab, count RPC, account fallback, and All Payments
        res_default = Tx.get_unmatched_payments_for_pos(self.static_va.id)
        self.assertEqual([r['reference'] for r in res_default], ['WIN_RECENT_01'])

        res_acc_fallback = Tx.get_unmatched_payments_for_pos(False, account_number=self.static_va.account_number)
        self.assertEqual([r['reference'] for r in res_acc_fallback], ['WIN_RECENT_01'])

        self.assertEqual(Tx.get_unmatched_payments_count_for_pos(self.static_va.id), 1)

        all_default = Tx.get_all_unmatched_payments_for_pos(current_config_id=self.pos_config.id)
        all_refs_default = {p['reference'] for p in all_default['payments']}
        self.assertIn('WIN_RECENT_01', all_refs_default)
        self.assertNotIn('WIN_STALE_36H', all_refs_default)
        self.assertNotIn('WIN_STALE_6D', all_refs_default)

        # Stale transactions should also not broadcast live POS notifications
        with patch.object(type(self.session), '_broadcast_seerbit_va_event') as mock_broadcast:
            Tx._broadcast_unmatched_received(stale_6d_tx)
            mock_broadcast.assert_not_called()
            Tx._broadcast_unmatched_received(recent_tx)
            mock_broadcast.assert_called_once()

        # Configure 7 days via res.config.settings -> all three appear
        settings = self.env['res.config.settings'].with_company(self.company_a).create({
            'seerbit_pos_va_display_window_days': 7,
        })
        settings.execute()
        self.assertEqual(self.company_a.seerbit_pos_va_display_window_days, 7)

        res_7d = Tx.get_unmatched_payments_for_pos(self.static_va.id)
        self.assertEqual(
            {r['reference'] for r in res_7d},
            {'WIN_RECENT_01', 'WIN_STALE_36H', 'WIN_STALE_6D'},
        )
        self.assertEqual(Tx.get_unmatched_payments_count_for_pos(self.static_va.id), 3)

        all_7d = Tx.get_all_unmatched_payments_for_pos(current_config_id=self.pos_config.id)
        self.assertEqual(
            {p['reference'] for p in all_7d['payments']},
            {'WIN_RECENT_01', 'WIN_STALE_36H', 'WIN_STALE_6D'},
        )
        self.assertFalse(stale_36h_tx.pos_order_id)
