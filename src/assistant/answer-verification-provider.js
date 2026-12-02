'use strict';

function create(config=require('../config'),factory=require('../ai/provider').createProviderUnobserved){
 if(!config.ai.configured)return null;
 // The independent check returns one boolean and a short reason in 500 tokens.
 // Keep the standard model and strict evidence check, without spending that
 // bounded response on adaptive thinking before any verdict can be returned.
 return factory(config.ai.provider,{...config.ai.tier('standard'),effort:'none'});
}
module.exports={create};
