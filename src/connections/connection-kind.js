'use strict';
const SHIPPING=new Set(['shippo','shipengine','shipstation','shipstation_v2','easypost','shipstation_custom_store']);
function isShipping(connection){return SHIPPING.has(connection?.provider_type);}
module.exports={isShipping};
