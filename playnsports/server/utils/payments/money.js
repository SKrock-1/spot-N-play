// Every provider is normalised to integer paise internally.
//
// Razorpay speaks paise. Cashfree and Zoho speak rupees as a decimal number
// or string. Converting at the provider boundary means the controllers and
// the order guard only ever compare one unit, which removes a whole class of
// "₹1500 became ₹15" bugs.

export const toPaise = (value) => Math.round(Number(value) * 100);

export const toRupees = (paise) => Math.round(Number(paise)) / 100;

/** Cashfree/Zoho want a decimal string like "1499.00". */
export const rupeesString = (paise) => (Math.round(Number(paise)) / 100).toFixed(2);

/** Cashfree accepts a number with up to two decimals. */
export const rupeesNumber = (paise) => Math.round(Number(paise)) / 100;

/** The input is already in paise; just normalise to an integer. */
export const asPaise = (paise) => Math.round(Number(paise) || 0);
