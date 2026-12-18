"use strict";
// What a Function sends the owner's chat can carry any words the agent wrote into its database. The runner's own notices
// never pass through a Function, so every message that does leaves under another opening, and any line of it that reads as a
// notice is marked.
var LABEL = "MongoDBot:";
var MARK = "(not from the runner) ";
// Bot API sendMessage: the text is 1-4096 characters.
var LIMIT = 4096;
// A direction override shows text in another order than it was written.
var OVERRIDES = /[\u202d\u202e]/g;
var LINE_BREAKS = /([\n\r\u000b\u000c\u0085\u2028\u2029])/;

// The characters of other alphabets, the digit zero and, for the capital I, the l, the digit one and the bar that Unicode's
// confusables.txt (UTS #39, version 18.0.0, 2026-08-06) maps to one of the eight letters of "runner notice" (to "l", which
// that file also gives for I), with the other case of each letter, as written and after the decomposition below has taken
// the wide, styled and accented forms back to the plain letters. A look-alike counts as the letter it imitates.
var LOOK_ALIKES = [
  ["c", /[\u03F2\u03F9\u0421\u0441\u1004\u105A\u13DF\u1C83\u1D04\u2CA4-\u2CA5\uA4DA\uABAF\u{102A2}\u{10302}\u{10415}\u{1043D}\u{1051B}\u{118E9}\u{118F2}\u{1D134}\u{1F74C}]/gu],
  ["e", /[\u{1DF81}\u0395\u03B5\u0415\u0435\u04BC-\u04BD\u13AC\u212E\u22FF\u2D39\uA4F0\uA5CB\uAB32\uAB7C\u{10286}\u{118A6}\u{118AE}\u{118C6}\u{118CE}]/gu],
  ["i", /[l1|\uFE31ǀӀӏ׀וןا١۱ߊ।၊ᛁᛐ↿∣⏽│┃ⵊⵏꓲꕯꞁꟾ꠰꣎꩝\u{1028A}\u{10309}\u{10320}\u{1050E}\u{10926}\u{10C3E}\u{10CA5}\u{10CFA}\u{11047}\u{110C0}\u{11141}\u{111C5}\u{113D4}\u{1144B}\u{115C5}\u{11641}\u{11C41}\u{11DDA}\u{11DE1}\u{16D63}\u{16EAA}\u{16F28}\u{1D100}\u{1D377}\u{1E141}\u{1E8C7}\u{1ED01}\u00A1\u0131\u0196\u0269-\u026A\u0399\u03B9\u0406\u0456\u0552\u0582\u13A5\u2373\u2C92-\u2C93\uA646-\uA647\uA7AE\uAB75\u{118A3}\u{118C3}]/gu],
  ["n", /[\u039D\u03BD\u0548\u054C\u0578\u057C\u2C9A-\u2C9B\uA4E0\u{10513}\u{11ABE}]/gu],
  ["o", /[\u0030\u{11DE0}\u039F\u03A3\u03BF\u03C3\u03EC-\u03ED\u041E\u043E\u0555\u0585\u05E1\u0647\u0665\u06BE\u06C1\u06D5\u06F5\u07C0\u07CB\u0840\u0966\u09E6\u0A66\u0AE6\u0B20\u0B66\u0BE6\u0C02\u0C66\u0C82\u0CE6\u0D02\u0D20\u0D66\u0D82\u0E50\u0ED0\u101D\u1040\u10FF\u110B\u11BC\u12D0\u17E0\u1A45\u1A80\u1A90\u1BEA\u1C82\u1CBF\u1D0F\u1D11\u2C9E-\u2C9F\u2D54\u3007\uA4F3\uAB3D\u{10292}\u{102AB}\u{1030F}\u{10404}\u{1042C}\u{104C2}\u{104EA}\u{10516}\u{1092C}\u{10C17}\u{10D07}\u{11124}\u{11302}\u{114D0}\u{118A8}\u{118B5}\u{118B7}\u{118C8}\u{118D5}\u{118D7}\u{118E0}\u{16AE9}\u{1E140}\u{1E2F0}]/gu],
  ["r", /[\u01A6\u024C-\u024D\u0280\u0413\u0433\u13A1\u13B1\u13D2\u1587\u1D26\u2C84-\u2C85\uA4E3\uAB47-\uAB48\uAB71\uAB81\uABA2\u{104B4}\u{104DC}\u{16A19}\u{16F35}\u{1D216}]/gu],
  ["t", /[\u03A4\u03C4\u0422\u0442\u07E0\u13A2\u22A4\u27D9\u2CA6-\u2CA7\u3112\u4E05\uA4D4\uA50B\uAB72\u{10297}\u{102B1}\u{10315}\u{118BC}\u{118DC}\u{16F0A}\u{1D373}\u{1F768}]/gu],
  ["u", /[\u01B2\u028B\u03A5\u03C5\u054D\u057D\u1200\u144C\u1D1C\u222A\u22C3\uA4F4\uA79E-\uA79F\uAB4E\uAB52\u{104CE}\u{104F6}\u{118B8}\u{118D8}\u{16F42}]/gu],
];

function foldLookAlikes(text) {
  LOOK_ALIKES.forEach(function (entry) {
    text = text.replace(entry[1], entry[0]);
  });
  return text;
}

// Letters alone: spacing, markup, invisible characters (the Hangul filler letters draw as blank space and count as letters, so
// every default-ignorable character is dropped), accents and wide letters change nothing, and a look-alike letter of another
// alphabet, or an l, a 1 or a | for a capital I, is the letter it imitates. A notice that comes after other words of its line
// reads as a notice too, since a long run of blanks can wrap it onto a row of its own.
// The look-alikes are folded before the decomposition as well as after it: it turns some of the listed characters (U+03F2,
// U+03F9, U+FE31) into others that are not on the list, so after it alone they would no longer fold to their letter. The
// reading after the decomposition alone stays too, so that nothing the line was marked for before is let go.
function readsAsNotice(line) {
  var reads = function (text) {
    var plain = foldLookAlikes(text.normalize("NFKD").replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
    return plain.replace(/[^\p{L}]/gu, "").toLowerCase().indexOf("runnernotice") !== -1;
  };
  return reads(line) || reads(foldLookAlikes(line));
}

exports.chatText = function (text) {
  var marked = text
    .replace(OVERRIDES, "")
    .split(LINE_BREAKS)
    .map(function (part, at) {
      return at % 2 === 0 && readsAsNotice(part) ? MARK + part : part;
    })
    .join("");
  var out = marked.indexOf(LABEL) === 0 ? marked : LABEL + "\n" + marked;
  return out.length > LIMIT ? out.slice(0, LIMIT - 3).replace(/[\ud800-\udbff]$/, "") + "..." : out;
};
