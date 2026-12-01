# -*- coding: utf-8 -*-
from odoo import models, fields

class AccountPayment(models.Model):
    _inherit = 'account.payment'

    seerbit_va_id = fields.Many2one(
        'seerbit.virtual.account', 
        string='Seerbit Virtual Account',
        help="The Virtual Account that received or initiated this payment."
    )
    seerbit_payment_link_id = fields.Many2one(
        'pos_seerbit.payment.link',
        string='Seerbit Payment Link',
        help="The Payment Link that received this payment."
    )

    def _reconcile_seerbit_bank_statement(self, partner_bank=False, payment_ref=None):
        """Auto-create and reconcile a bank statement line when the payment posts
        to a reconcilable outstanding account rather than bank-direct."""
        self.ensure_one()
        if self.state != 'in_process' or getattr(self, 'is_matched', False):
            return False

        liquidity_lines, _, _ = self._seek_for_lines()
        reconcilable_liquidity = liquidity_lines.filtered(
            lambda l: l.account_id.reconcile
            and l.account_id != self.journal_id.default_account_id
            and not l.reconciled
        )
        if not reconcilable_liquidity:
            return False

        default_ref = 'Seerbit Payout' if self.payment_type == 'outbound' else 'Seerbit Auto Sync'
        st_vals = {
            'payment_ref': payment_ref or self.memo or default_ref,
            'journal_id': self.journal_id.id,
            'amount': self.amount if self.payment_type == 'inbound' else -self.amount,
            'date': self.date,
            'partner_id': self.partner_id.id if self.partner_id else False,
        }
        if partner_bank:
            st_vals['partner_bank_id'] = partner_bank.id

        st_line = self.env['account.bank.statement.line'].create(st_vals)
        if st_line.move_id.state == 'draft':
            st_line.move_id.action_post()

        suspense_line = st_line.move_id.line_ids.filtered(
            lambda l: l.account_id == st_line.journal_id.suspense_account_id
        )
        if not suspense_line:
            suspense_line = st_line.move_id.line_ids.filtered(
                lambda l: l.account_id != st_line.journal_id.default_account_id
            )[:1]
        if not suspense_line:
            return False

        suspense_line.account_id = reconcilable_liquidity[0].account_id.id
        (suspense_line | reconcilable_liquidity).reconcile()
        return True
