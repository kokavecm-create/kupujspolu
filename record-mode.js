'use strict';
const TEST_LEAD_PREFIX = 'Režim dopytu: TEST\n';
const isTestLead = row => String(row?.upload_id||'').startsWith('LEAD-') && String(row?.billing_note||'').startsWith(TEST_LEAD_PREFIX);
const isTestOrder = row => String(row?.upload_id||'').startsWith('UPL-ACT-') && /^Režim: TEST - nevystavovať reálnu faktúru$/m.test(String(row?.billing_note||''));
function activationInvoiceAllowed(member) { return member?.test_mode === false && !!member.paid_at; }
module.exports={TEST_LEAD_PREFIX,isTestLead,isTestOrder,activationInvoiceAllowed};
