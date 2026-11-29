'use strict';
// Presentation only. Source records, audit evidence and navigation IDs stay intact.
function ownerCardText(value,timeZone='UTC'){const dates=require('./formatting').forTimeZone(timeZone);return String(value??'')
 .replace(/\b((?:External|Square|Clover|Shopify|Stripe) refund)\s+[A-Za-z0-9_:/.-]+\s+is financial evidence only/gi,'$1 is financial evidence only')
 .replace(/^Imported from ((?:Shopify|Square|Clover)\b[^;\r\n]*);\s*(?:gid:\/\/\S+|[A-Za-z0-9_.:/=-]{6,})$/i,'Imported from $1')
 .replace(/\b(Shopify|Square|Clover)[-_:](product|item|variant|variation|location|merchant|order|payment|refund)[-_:][A-Za-z0-9_.:/=-]{6,}/gi,'$1 $2')
 .replace(/\b((?:Shopify|Square|Clover)\s+(?:product|item|variant|variation|location|merchant|payment|refund))(?:\s+(?:ID|reference))?\s*[:#]\s*[A-Za-z0-9_.:/=-]{6,}/gi,'$1')
 .replace(/gid:\/\/shopify\/[A-Za-z]+\/[A-Za-z0-9/?=&_-]+/gi,'Shopify record')
 .replace(/\b(?:re|pi|ch|evt|gid)_[A-Za-z0-9]{8,}\b/g,'payment record')
 .replace(/\b(?:Shopify\s+)?refund(?:\s+(?:ID|reference))?\s*[:#]?\s*\d{8,}\b/gi,'Refund requiring review')
 .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,'record')
 .replace(/\bwebhook(?:s)?\b/gi,'incoming updates')
 .replace(/\boutbox\b/gi,'pending updates')
 .replace(/\bcanonical\s+/gi,'')
 .replace(/\bprovider read[- ]?back\b/gi,'confirmation from the connected service')
 .replace(/\bsynchroni[sz]ation\b|\bsync\b/gi,'connection update')
 .replace(/(?<![\w/=-])\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g,date=>dates.dateTime(date)||date)
 .replace(/(?<![\w/=-])\d{4}-\d{2}-\d{2}(?![\w/-])/g,date=>dates.date(date)||date);}
module.exports={ownerCardText};
