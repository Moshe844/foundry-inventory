'use strict';
const SHIPPING=new Set(['shippo','shipengine','shipstation','shipstation_v2','easypost','shipstation_custom_store']);
function isShipping(connection){return SHIPPING.has(connection?.provider_type);}
function isPaymentGateway(connection){return ['cardknox','stripe'].includes(connection?.provider_type);}
// Payment and carrier accounts are used on demand. A quiet account is not a
// missed catalogue or mailbox check; recorded failures still require review.
function expectsRecurringActivity(connection){return !isShipping(connection)&&!isPaymentGateway(connection);}
module.exports={isShipping,isPaymentGateway,expectsRecurringActivity};
