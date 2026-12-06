'use strict';
const profiles={
 packaging:{title:'Packaging wholesale',description:'Keep cartons, bags and packaging supplies moving from supplier delivery to customer order.',
  catalog:'Packaging catalog',catalogDetail:'Products, sizes and supplier pack references.',
  receiving:'Receive cases and pallets',receivingDetail:'Book in the quantities that physically arrive.',
  buying:'Replenish packaging stock',buyingDetail:'Review low stock and prepare supplier orders.'},
 hardware:{title:'Hardware & industrial supply',description:'Keep parts, tools and industrial supplies ready for the next customer order.',
  catalog:'Parts and product catalog',catalogDetail:'Part numbers, variants and supplier references.',
  receiving:'Receive boxes and cases',receivingDetail:'Check supplier packs against the delivered units.',
  buying:'Replenish parts and supplies',buyingDetail:'Review low stock and prepare supplier orders.'},
 wholesale:{title:'Wholesale & distribution',description:'Run purchasing, warehouse stock and customer fulfillment from one place.',
  catalog:'Product catalog',catalogDetail:'Products, SKUs and supplier pack references.',
  receiving:'Receive a delivery',receivingDetail:'Record delivered quantities against purchase orders.',
  buying:'Review replenishment',buyingDetail:'Check stock needs and prepare supplier orders.'},
};
function present(profile,{user}={}){
 const key=Object.hasOwn(profiles,profile?.key)?profile.key:null;
 const selected=profiles[key||'wholesale'];
 return {...selected,key,revision:profile?.revision||0,options:require('../../operations/postgres-industry-profile').options,
  tasks:[{label:selected.catalog,detail:selected.catalogDetail,href:'/inventory',icon:'box',permission:'VIEW'},
   {label:selected.receiving,detail:selected.receivingDetail,href:'/purchasing/receive',icon:'receive',permission:'RECEIVE_PO'},
   {label:'Pick and fulfill orders',detail:'Review customer orders and prepare the next shipment.',href:'/fulfilment',icon:'ship',permission:'FULFILL_SALES'},
   {label:selected.buying,detail:selected.buyingDetail,href:'/purchasing',icon:'purchasing',permission:'VIEW_PURCHASING'}]
   .filter(task=>!user||require('../../actions/permissions').can(user,task.permission))};
}
module.exports={present};
