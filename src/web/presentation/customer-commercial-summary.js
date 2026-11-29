'use strict';
const terms=require('../../sales/customer-commercial-terms'),money=require('../../domain/currency');
function summary(row={},currency){
 return {paymentTerms:terms.describe(row.terms_kind?{...row,kind:row.terms_kind}:null,currency),
  creditLimit:row.credit_limit_minor==null?'No saved limit':money.format(row.credit_limit_minor,row.credit_currency||currency)};
}
module.exports={summary};
