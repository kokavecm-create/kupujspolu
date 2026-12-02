"use strict";
function summarizeRefunds(refunds, price=12900) {
  let amount=0, pending=false, failed=false;
  for(const r of refunds){
    if(!Number.isSafeInteger(r.amount)||r.amount<0||r.currency!=="eur") throw Error("Invalid Stripe refund amount/currency");
    if(r.status==="succeeded") amount+=r.amount;
    else if(["pending","requires_action"].includes(r.status)) pending=true;
    else if(["failed","canceled"].includes(r.status)) failed=true;
    else throw Error("Unknown Stripe refund status");
  }
  if(amount>price) throw Error("Refund exceeds payment");
  return {amount, state:amount===price?"refunded":amount>0?"partial_refund":"paid", refundStatus:pending?"pending":amount===price?"succeeded":failed?"failed":amount>0?"partial":"none"};
}
module.exports={summarizeRefunds};
