/**
 * Converts mathematical, scientific, and markdown notation into natural
 * spoken words for Sarvam Bulbul TTS — while leaving the visual chat
 * transcript and notebook board cleanly formatted with Unicode symbols.
 */

const SUBSCRIPT_MAP = {
  "₀": "0",
  "₁": "1",
  "₂": "2",
  "₃": "3",
  "₄": "4",
  "₅": "5",
  "₆": "6",
  "₇": "7",
  "₈": "8",
  "₉": "9",
};

const SUPERSCRIPT_DIGITS = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "⁻": "-",
  "⁺": "+",
};

const CHEMICAL_SPEECH_MAP = [
  [/(?<![A-Za-z])(\d*)H[₂2]SO[₄4](?![A-Za-z0-9₀-₉])/g, "$1 H 2 S O 4"],
  [/(?<![A-Za-z])(\d*)H[₂2]O[₂2](?![A-Za-z0-9₀-₉])/g, "$1 H 2 O 2"],
  [/(?<![A-Za-z])(\d*)H[₂2]O(?![A-Za-z0-9₀-₉])/g, "$1 H 2 O"],
  [/(?<![A-Za-z])(\d*)CO[₂2](?![A-Za-z0-9₀-₉])/g, "$1 C O 2"],
  [/(?<![A-Za-z])(\d*)O[₂2](?![A-Za-z0-9₀-₉])/g, "$1 O 2"],
  [/(?<![A-Za-z])(\d*)N[₂2](?![A-Za-z0-9₀-₉])/g, "$1 N 2"],
  [/(?<![A-Za-z])(\d*)H[₂2](?![A-Za-z0-9₀-₉])/g, "$1 H 2"],
  [/(?<![A-Za-z])(\d*)NH[₃3](?![A-Za-z0-9₀-₉])/g, "$1 N H 3"],
  [/(?<![A-Za-z])(\d*)CH[₄4](?![A-Za-z0-9₀-₉])/g, "$1 C H 4"],
  [/(?<![A-Za-z])(\d*)NaOH(?![A-Za-z0-9₀-₉])/g, "$1 N a O H"],
  [/(?<![A-Za-z])(\d*)NaCl(?![A-Za-z0-9₀-₉])/g, "$1 N a C l"],
  [/(?<![A-Za-z])(\d*)HCl(?![A-Za-z0-9₀-₉])/g, "$1 H C l"],
  [/(?<![A-Za-z])(\d*)HNO[₃3](?![A-Za-z0-9₀-₉])/g, "$1 H N O 3"],
  [/(?<![A-Za-z])(\d*)Na[₂2]SO[₄4](?![A-Za-z0-9₀-₉])/g, "$1 N a 2 S O 4"],
  [/(?<![A-Za-z])(\d*)CaCO[₃3](?![A-Za-z0-9₀-₉])/g, "$1 C a C O 3"],
  [/(?<![A-Za-z])(\d*)C[₆6]H[₁1][₂2]O[₆6](?![A-Za-z0-9₀-₉])/g, "$1 C 6 H 12 O 6"],
  [/(?<![A-Za-z])(\d*)Fe[₂2]O[₃3](?![A-Za-z0-9₀-₉])/g, "$1 F e 2 O 3"],
];

const GREEK_AND_SYMBOL_MAP = [
  [/⇌|⇄/g, " is in equilibrium with "],
  [/→|⇒|⟹/g, " gives "],
  [/←/g, " comes from "],
  [/≥/g, " greater than or equal to "],
  [/≤/g, " less than or equal to "],
  [/≠/g, " is not equal to "],
  [/≈/g, " approximately "],
  [/±/g, " plus or minus "],
  [/∝/g, " is proportional to "],
  [/∞/g, " infinity "],
  [/√\s*\(([^)]+)\)/g, " square root of $1 "],
  [/√\s*([a-zA-Z0-9]+)/g, " square root of $1 "],
  [/√/g, " square root of "],
  [/°C/g, " degrees Celsius"],
  [/°F/g, " degrees Fahrenheit"],
  [/°/g, " degrees"],
  [/Δ/g, " delta "],
  [/θ/g, " theta "],
  [/π/g, " pi "],
  [/λ/g, " lambda "],
  [/μ/g, " mu "],
  [/ω/g, " omega "],
  [/Ω/g, " ohm "],
  [/α/g, " alpha "],
  [/β/g, " beta "],
  [/γ/g, " gamma "],
  [/σ/g, " sigma "],
  [/Σ/g, " sum of "],
  [/×/g, " times "],
  [/÷/g, " divided by "],
];

export function formatForSpokenTts(rawText = "") {
  if (!rawText || typeof rawText !== "string") return "";

  let s = rawText;

  // 1. Strip markdown, bullets, emojis, URLs, and raw LaTeX delimiters
  s = s
    .replace(/https?:\/\/\S+/g, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*[-•*]\s+/gm, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\$\$/g, " ")
    .replace(/\$/g, " ")
    .replace(/[*#`_~[\]]/g, "");

  // 2. Common LaTeX commands before stripping backslashes
  s = s
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, " $1 over $2 ")
    .replace(/\\sqrt\{([^{}]+)\}/g, " square root of $1 ")
    .replace(/\\times/g, " times ")
    .replace(/\\div/g, " divided by ")
    .replace(/\\pm/g, " plus or minus ")
    .replace(/\\approx/g, " approximately ")
    .replace(/\\neq/g, " is not equal to ")
    .replace(/\\leq/g, " less than or equal to ")
    .replace(/\\geq/g, " greater than or equal to ")
    .replace(/\\rightarrow|\\to/g, " gives ")
    .replace(/\\theta/g, " theta ")
    .replace(/\\pi/g, " pi ")
    .replace(/\\Delta/g, " delta ")
    .replace(/\\lambda/g, " lambda ")
    .replace(/\\omega/g, " omega ")
    .replace(/\\alpha/g, " alpha ")
    .replace(/\\beta/g, " beta ")
    .replace(/\\/g, " ");

  // 3. Common scientific units before generic slash/power rules
  s = s
    .replace(/\bm\/s[²2]\b/gi, "meters per second squared")
    .replace(/\bm\/s\b/gi, "meters per second")
    .replace(/\bkm\/h\b/gi, "kilometers per hour")
    .replace(/\bkm\/hr\b/gi, "kilometers per hour")
    .replace(/\bJ\/mol\b/g, "joules per mole")
    .replace(/\bg\/mol\b/g, "grams per mole")
    .replace(/\bmol\/L\b/g, "moles per liter")
    .replace(/\bN\/m[²2]\b/g, "newtons per meter squared");

  // 4. Common chemical formulas (speak cleanly letter-by-letter / digit)
  for (const [pattern, replacement] of CHEMICAL_SPEECH_MAP) {
    s = s.replace(pattern, replacement);
  }

  // 5. Convert remaining Unicode subscripts (e.g., x₁ -> x 1)
  s = s.replace(/[₀₁₂₃₄₅₆₇₈₉]+/g, (m) => {
    const digits = m.split("").map((ch) => SUBSCRIPT_MAP[ch] || ch).join("");
    return ` ${digits} `;
  });

  // 6. Trig & variable squared/cubed (sin²θ -> sine squared theta, x² -> x squared)
  s = s
    .replace(/\bsin[²2]/gi, "sine squared ")
    .replace(/\bcos[²2]/gi, "cos squared ")
    .replace(/\btan[²2]/gi, "tan squared ")
    .replace(/\bsin\b/g, "sine")
    .replace(/([a-zA-Z0-9)])\s*\^2\b/g, "$1 squared")
    .replace(/([a-zA-Z0-9)])\s*\^3\b/g, "$1 cubed")
    .replace(/([a-zA-Z0-9)])\s*\^\s*\(?(-?\d+)\)?/g, "$1 to the power $2")
    .replace(/([a-zA-Z0-9)])²/g, "$1 squared")
    .replace(/([a-zA-Z0-9)])³/g, "$1 cubed")
    .replace(/([a-zA-Z0-9)])([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+)/g, (_, base, sup) => {
      const exp = sup.split("").map((ch) => SUPERSCRIPT_DIGITS[ch] || ch).join("");
      if (exp === "2") return `${base} squared`;
      if (exp === "3") return `${base} cubed`;
      return `${base} to the power ${exp}`;
    });

  // 7. Greek letters & math operators
  for (const [pattern, replacement] of GREEK_AND_SYMBOL_MAP) {
    s = s.replace(pattern, replacement);
  }

  // 8. Standalone arithmetic operators, percentages, and em-dashes (keep hyphenated words intact!)
  s = s
    .replace(/(\d+(?:\.\d+)?)\s*%/g, "$1 percent")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\s*=\s*/g, " equals ")
    .replace(/(\w)\s*\+\s*(\w)/g, "$1 plus $2")
    .replace(/([0-9a-zA-Z)])\s+-\s+([0-9a-zA-Z(])/g, "$1 minus $2");

  // 9. Final whitespace & punctuation cleanup for smooth TTS prosody
  s = s
    .replace(/\s+([,.;!?।])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  return s;
}

export default formatForSpokenTts;
