// The password inside an address (scheme://name:password@host), for every place that hides one: the card, the audit, the
// failed-start log. It is anchored on "://" and not on the scheme before it: a rule that reads the scheme takes time that
// grows with the square of a line of hyphenated words, and a bound on the scheme's length leaves a password after a longer
// scheme in view. The name and the password cannot hold "/", ":" (the name) or "@", so each match ends at the next one and
// the cost of a line is linear in its length.
export const ADDRESS_PASSWORD = /(:\/\/[^\s/:@]*:)([^\s@/]+)(@)/g;

export const maskAddressPasswords = (text) => text.replace(ADDRESS_PASSWORD, "$1***$3");
