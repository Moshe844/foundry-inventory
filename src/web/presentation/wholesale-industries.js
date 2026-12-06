'use strict';

// Marketing examples only. These never select an inventory model, gate signup,
// change permissions or restrict the industries an existing business can serve.
const industries = [
  {
    path: '/industries/packaging', name: 'Packaging wholesalers',
    title: 'Inventory management for packaging wholesalers',
    heading: 'Keep packaging stock ready for your next customer order.',
    description: 'Inventory management for packaging wholesalers: products and SKUs, supplier packs, partial receiving, customer orders and stock across warehouses.',
    introduction: 'Manage cartons, bags, protective packaging and shipping supplies in one place. Keep supplier pack sizes, warehouse quantities and customer commitments connected as orders move through your business.',
    example: 'Illustrative workflow: a case of 24 cartons',
    steps: [
      ['Bring in your catalog', 'Import your spreadsheet, review the preview and approve the products, SKUs, locations and opening quantities.'],
      ['Buy by the case', 'Record 24 cartons per supplier case. An order for 10 cases represents 240 cartons in your stocking unit.'],
      ['Receive what arrives', 'Receive 6 cases as 144 cartons. Keep the remaining 96 cartons incoming until the rest physically arrives.'],
      ['Sell and fulfill individually', 'Reserve 30 cartons for a customer. With 144 on hand, 114 remain available. Fulfill 20 first: 124 stay on hand, including the 10 still reserved.'],
    ],
    questions: ['Which carton SKUs need replenishment?', 'What stock is available across our warehouses?', 'Which purchase orders are still waiting for goods?'],
  },
  {
    path: '/industries/hardware', name: 'Hardware & industrial supply wholesalers',
    title: 'Inventory management for hardware and industrial supply wholesalers',
    heading: 'Keep hardware and industrial supplies moving from shelf to customer.',
    description: 'Inventory management for hardware and industrial supply wholesalers: part numbers, supplier packs, warehouse locations, customer orders, returns and stock history.',
    introduction: 'Manage fasteners, tools, fittings and industrial consumables with clear SKU and part references. See what is on the shelf, committed to customers or still due from suppliers.',
    example: 'Illustrative workflow: a box of 100 fasteners',
    steps: [
      ['Bring in your parts list', 'Import your product and SKU spreadsheet. Review supplier references, warehouse locations and quantities before approving the import.'],
      ['Record the supplier pack', 'Set a box to 100 fasteners. An order for 5 boxes represents 500 individual fasteners in stock.'],
      ['Receive a partial delivery', 'Receive 3 boxes as 300 fasteners. The other 200 remain incoming; an invoice alone does not receive goods.'],
      ['Reserve, pick and fulfill', 'Reserve 75 fasteners: 225 remain available. Fulfill 50 for pickup: 250 stay on hand, including the 25 still reserved for the order.'],
    ],
    questions: ['Which fasteners are running low?', 'What is reserved for open customer orders?', 'Which products have not moved recently?'],
  },
];

module.exports = { industries };
