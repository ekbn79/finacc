// Sample shop used when MobiPOS is tried without EKBN MobiFinAcc App. Every name, price and number is invented.
const VAT = 1750; // Malawi standard rate, 17.5%
const rows = [
  ['Maize flour 5 kg', 'Groceries', 8500, 7100, 0, 38, '6001000000017'], ['Kilombero rice 2 kg', 'Groceries', 6800, 5400, 0, 24, '6001000000024'],
  ['Cooking oil 1 L', 'Groceries', 7200, 5900, VAT, 4, '6001000000031'], ['Brown sugar 1 kg', 'Groceries', 3900, 3200, VAT, 19, '6001000000048'],
  ['Fresh milk 500 ml', 'Groceries', 1600, 1250, 0, 30, '6001000000055'], ['Brown bread', 'Bakery', 2400, 1900, 0, 11, '6001000000062'],
  ['Mandasi', 'Bakery', 300, 140, 0, 16, ''], ['Tomatoes', 'Fresh', 2200, 1300, 0, 14.5, '', 'kg'],
  ['Onions', 'Fresh', 2600, 1700, 0, 21, '', 'kg'], ['Usipa, dried', 'Fresh', 12000, 8800, 0, 6.2, '', 'kg'],
  ['Cola 500 ml', 'Drinks', 1200, 850, VAT, 46, '6001000000109'], ['Still water 1 L', 'Drinks', 900, 520, VAT, 33, '6001000000116'],
  ['Ground coffee 250 g', 'Drinks', 12500, 9300, VAT, 3, '6001000000123'], ['Laundry soap bar', 'Household', 1800, 1250, VAT, 27, '6001000000130'],
  ['Candles, pack of 6', 'Household', 3000, 2100, VAT, 0, '6001000000147'], ['Phone charging', 'Services', 500, 0, VAT, null, ''],
];
export const sampleShop = () => ({
  business: { id: 'sample', name: 'Sample corner shop', currency: 'MWK', tax_id: null, collections: 'simulated', fiscal: 'simulated', address: ['Sample address'],
    mobile_money_providers: ['Airtel Money', 'TNM Mpamba'],
    banks: ['National Bank of Malawi', 'Standard Bank', 'FDH Bank', 'NBS Bank', 'First Capital Bank', 'Ecobank', 'CDH Investment Bank', 'Centenary Bank'] },
  codes: ['TRYMOB1P'],
  products: rows.map(([name, category, price, cost, tax_bp, stock, barcode, unit = 'each'], i) => ({ id: 'p' + (i + 1), sku: 'SKU' + (101 + i), barcode, name, category, unit,
    price: price * 100, cost: cost * 100, tax_bp, stock: Math.round((stock || 0) * 1000), track_stock: stock !== null, active: true })),
  customers: [
    { id: 'c1', name: 'Lakeview Kitchen', phone: '555 0142', balance: 4500000, credit_limit: 15000000, active: true },
    { id: 'c2', name: 'Hilltop School', phone: '555 0177', balance: 0, credit_limit: 40000000, active: true },
  ],
});
export const sampleStaff = [['Chikondi', 'cashier', '1111'], ['Grace', 'manager', '2222']];
