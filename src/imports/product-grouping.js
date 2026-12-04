'use strict';
const {ValidationError}=require('../domain/errors');
const {codeKey}=require('../domain/catalog-identity');
function validate(mode,mappings){
 if(mode===undefined)return;
 if(!['name','sku'].includes(mode))throw new ValidationError('Choose how the file groups products and SKUs.');
 if(mode==='name'&&(mappings.name===undefined||mappings.code===undefined))throw new ValidationError('Map both Product name and SKU before grouping SKUs by product name.');
}
function key(parsed){return JSON.stringify([codeKey(parsed.name),parsed.trackingMode,codeKey(parsed.unitLabel)]);}
function apply(parsed,state,problems){
 if(parsed.existingSkuId||parsed.variants.length)return;
 if(!parsed.code){problems.push({code:'invalid_identity',message:'Every row grouped by product name needs its exact SKU code. Supply the missing SKU before importing.'});return;}
 parsed.productGrouping='name';
 // These are product-level properties. Different SKU prices, barcodes and
 // stock locations remain separate; conflicting shared details need review.
 const groups=state.productGroups??=new Map(),id=key(parsed),profile=JSON.stringify([parsed.description||null,parsed.sourceFacts?.Category||null]);
 const skuKey='sku:'+codeKey(parsed.code),priorGroup=groups.get(skuKey);
 if(priorGroup!==undefined&&priorGroup!==id)problems.push({code:'conflicting_product_group',message:'The same SKU is assigned to different product names, units or tracking methods. Correct its product identity before importing.'});
 else groups.set(skuKey,id);
 const previous=groups.get(id);
 if(previous!==undefined&&previous!==profile)problems.push({code:'conflicting_product_group',message:'SKUs grouped under this product name have different descriptions or categories. Make those shared product details consistent, or keep these SKUs as separate products.'});
 else groups.set(id,profile);
}
module.exports={validate,key,apply};
