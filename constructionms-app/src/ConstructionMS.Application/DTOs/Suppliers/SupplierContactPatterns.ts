/**
 * Phone: digits, whitespace and "-.()+" with at least one digit, optionally followed by
 * an extension ("x", "ext" or "ext." and digits).
 */
export const PhonePattern = '[\\d\\s\\-.()+]*\\d[\\d\\s\\-.()+]*(?:(?:[eE][xX][tT]\\.?|[xX])\\s*\\d+)?'
/** Email: exactly one '@', neither first nor last. */
export const EmailAddressPattern = '[^@]+@[^@]+'

/** An M-Pesa Paybill or Till number: 5 to 8 digits. */
export const MpesaShortCodePattern = '\\d{5,8}'

export const phoneMessage = (name: string) => `The ${name} field is not a valid phone number.`
export const emailMessage = (name: string) => `The ${name} field is not a valid e-mail address.`
