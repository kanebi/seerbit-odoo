# -*- coding: utf-8 -*-
from odoo import api, fields, models


class PosPayment(models.Model):
    _inherit = 'pos.payment'

    seerbit_va_transaction_id = fields.Many2one(
        'seerbit.va.transaction',
        string="SeerBit Transaction",
        copy=False,
        readonly=True
    )
    seerbit_transaction_ref = fields.Char(
        string="SeerBit Reference",
        copy=False,
        readonly=True
    )
    seerbit_payer_name = fields.Char(
        string="SeerBit Payer Name",
        copy=False,
        readonly=True
    )
    seerbit_va_transaction_ids = fields.One2many(
        'seerbit.va.transaction',
        'pos_payment_id',
        string="SeerBit Transactions",
        readonly=True
    )
    seerbit_force_validated = fields.Boolean(
        string="Force Validated Offline",
        default=False,
        copy=False,
        readonly=True,
        help="Indicates this bank transfer payment was force-validated while offline."
    )

    @api.model_create_multi
    def create(self, vals_list):
        for vals in vals_list:
            ref = vals.get('seerbit_transaction_ref') or vals.get('transaction_id') or vals.get('payment_ref_no')
            if ref:
                if not vals.get('transaction_id'):
                    vals['transaction_id'] = ref
                if not vals.get('payment_ref_no'):
                    vals['payment_ref_no'] = ref
                if not vals.get('seerbit_transaction_ref'):
                    vals['seerbit_transaction_ref'] = ref
                if str(ref).startswith('OFFLINE_FORCE_') and not vals.get('seerbit_force_validated'):
                    vals['seerbit_force_validated'] = True
                if not vals.get('seerbit_va_transaction_id') and not str(ref).startswith('OFFLINE_FORCE_'):
                    tx = self.env['seerbit.va.transaction'].search([('reference', '=', ref)], limit=1)
                    if tx:
                        vals['seerbit_va_transaction_id'] = tx.id
            payer = vals.get('seerbit_payer_name') or vals.get('cardholder_name')
            if payer:
                if not vals.get('cardholder_name'):
                    vals['cardholder_name'] = payer
                if not vals.get('seerbit_payer_name'):
                    vals['seerbit_payer_name'] = payer
        return super().create(vals_list)


