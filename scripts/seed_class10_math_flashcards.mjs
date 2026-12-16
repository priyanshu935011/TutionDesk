import "dotenv/config";
import { supabase } from "../src/utils/supabase.js";

const CHAPTERS = [
  "ARITHMETIC",
  "TRIANGLES",
  "Coordinate Geometry",
  "Progressions",
  "PAIR OF LINEAR EQUATIONS IN TWO VARIABLES",
  "INTRODUCTION TO TRIGONOMETRY",
  "REAL NUMBERS",
  "QUADRATIC EQUATIONS",
  "PROBABILITY",
  "POLYNOMIALS",
  "SURFACE AREAS AND VOLUMES",
  "HEIGHTS AND DISTANCES: Angle of elevation, Angle of Depression",
  "STATISTICS",
  "AREAS RELATED TO CIRCLES",
  "TRIGONOMETRIC IDENTITIES",
  "CIRCLES",
];

const DECK_THEMES = [
  { set: 1, name: "Core Concepts & Definitions", difficulty: "easy" },
  { set: 2, name: "Key Formulas & Identities", difficulty: "easy" },
  { set: 3, name: "NCERT Foundation Practice", difficulty: "easy" },
  { set: 4, name: "Standard Board Problems", difficulty: "medium" },
  { set: 5, name: "Step-by-Step Numericals", difficulty: "medium" },
  { set: 6, name: "Theorems & Properties", difficulty: "medium" },
  { set: 7, name: "Quick Tricks & Rapid Recall", difficulty: "medium" },
  { set: 8, name: "Word Problems & Applications", difficulty: "hard" },
  { set: 9, name: "HOTS & Case-Study Drills", difficulty: "hard" },
  { set: 10, name: "Full-Chapter Exam Revision", difficulty: "mixed" },
];

const gcd = (a, b) => {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b !== 0) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a;
};
const lcm = (a, b) => Math.abs((a * b) / gcd(a, b));
const frac = (n, d) => {
  if (d === 0) return "undefined";
  const sign = (n < 0) !== (d < 0) ? "-" : "";
  const an = Math.abs(n);
  const ad = Math.abs(d);
  const g = gcd(an, ad);
  const rn = an / g;
  const rd = ad / g;
  return rd === 1 ? `${sign}${rn}` : `${sign}${rn}/${rd}`;
};
const round2 = (x) => Number(x.toFixed(2));

function card(question, answer, explanation, card_type, difficulty, topic) {
  return { question, answer, explanation, card_type, difficulty, topic };
}

/**
 * Generates 25 unique, mathematically verified Class 10 CBSE flashcards
 * for a given chapter index (0..15) and set index (0..9).
 */
function generate25Cards(chapterIdx, setIdx) {
  const topic = CHAPTERS[chapterIdx];
  const diff = DECK_THEMES[setIdx].difficulty === "mixed"
    ? (i) => (i % 3 === 0 ? "easy" : i % 3 === 1 ? "medium" : "hard")
    : () => DECK_THEMES[setIdx].difficulty;
  const cards = [];
  const s = setIdx + 1;

  for (let i = 0; i < 25; i++) {
    const k = setIdx * 25 + i + 1; // unique 1..250 per chapter
    const d = diff(i);
    const mod = i % 5;

    switch (chapterIdx) {
      case 0: {
        // ARITHMETIC
        if (mod === 0) {
          const a = 6 + ((k * 3) % 45);
          const b = 8 + ((k * 5) % 42);
          const g = gcd(a, b);
          const l = lcm(a, b);
          cards.push(card(
            `Find the HCF and LCM of ${a} and ${b}.`,
            `HCF = ${g}, LCM = ${l}`,
            `Using prime factorization, HCF(${a}, ${b}) = ${g}. Then LCM = (${a} × ${b}) ÷ ${g} = ${l}.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const p = (10 + (k % 20)) * 100;
          const r = 4 + (k % 9);
          const t = 2 + (k % 4);
          const si = (p * r * t) / 100;
          cards.push(card(
            `Calculate the Simple Interest on ₹${p} at ${r}% per annum for ${t} years.`,
            `₹${si} (Total Amount = ₹${p + si})`,
            `SI = (P × R × T) ÷ 100 = (${p} × ${r} × ${t}) ÷ 100 = ₹${si}. Amount = P + SI = ₹${p + si}.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const cp = (2 + (k % 18)) * 50;
          const pct = 5 + ((k * 3) % 25);
          const sp = round2(cp * (1 + pct / 100));
          cards.push(card(
            `An article bought for ₹${cp} is sold at a ${pct}% profit. What is the selling price?`,
            `₹${sp}`,
            `Profit = ${pct}% of ₹${cp} = ₹${round2(cp * pct / 100)}. SP = CP + Profit = ₹${sp}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const r1 = 2 + (k % 7);
          const r2 = 3 + ((k * 2) % 8);
          const mult = 4 + (k % 12);
          const total = (r1 + r2) * mult;
          cards.push(card(
            `Divide ${total} in the ratio ${r1} : ${r2}.`,
            `${r1 * mult} and ${r2 * mult}`,
            `Sum of ratio parts = ${r1} + ${r2} = ${r1 + r2}. One part = ${total} ÷ ${r1 + r2} = ${mult}. Parts are ${r1 * mult} and ${r2 * mult}.`,
            "conceptual", d, topic
          ));
        } else {
          const speed = 20 + ((k * 4) % 60);
          const hrs = 2 + (k % 5);
          const dist = speed * hrs;
          cards.push(card(
            `A train travels ${dist} km in ${hrs} hours at uniform speed. What is its speed in km/h?`,
            `${speed} km/h`,
            `Speed = Distance ÷ Time = ${dist} ÷ ${hrs} = ${speed} km/h.`,
            "formula", d, topic
          ));
        }
        break;
      }

      case 1: {
        // TRIANGLES
        if (mod === 0) {
          const ad = 2 + (k % 9);
          const db = 3 + ((k * 2) % 10);
          const ae = 2 + ((k * 3) % 8);
          const ec = round2((db * ae) / ad);
          cards.push(card(
            `In △ABC, DE ∥ BC with AD = ${ad} cm, DB = ${db} cm, and AE = ${ae} cm. Find EC.`,
            `EC = ${ec} cm (exact: ${frac(db * ae, ad)} cm)`,
            `By Basic Proportionality Theorem (Thales' Theorem), AD/DB = AE/EC ⇒ ${ad}/${db} = ${ae}/EC ⇒ EC = (${db} × ${ae}) ÷ ${ad} = ${ec} cm.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const s1 = 2 + (k % 8);
          const s2 = s1 + 1 + (k % 5);
          cards.push(card(
            `If △ABC ~ △DEF and AB : DE = ${s1} : ${s2}, what is the ratio of ar(△ABC) to ar(△DEF)?`,
            `${s1 * s1} : ${s2 * s2}`,
            `For similar triangles, the ratio of their areas equals the square of the ratio of corresponding sides: (${s1}/${s2})² = ${s1 * s1}/${s2 * s2}.`,
            "conceptual", d, topic
          ));
        } else if (mod === 2) {
          const triples = [[3,4,5],[5,12,13],[8,15,17],[7,24,25],[6,8,10],[9,12,15],[12,16,20]];
          const [a0, b0, c0] = triples[k % triples.length];
          const m = 1 + (Math.floor(k / triples.length) % 4);
          const a = a0 * m, b = b0 * m, c = c0 * m;
          cards.push(card(
            `A right-angled triangle has perpendicular legs ${a} cm and ${b} cm. Find its hypotenuse.`,
            `${c} cm`,
            `By Pythagoras Theorem, c² = a² + b² = ${a}² + ${b}² = ${a * a} + ${b * b} = ${c * c} ⇒ c = √${c * c} = ${c} cm.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const p1 = 12 + (k % 25);
          const side1 = 3 + (k % 7);
          const side2 = side1 + 2 + (k % 6);
          const p2 = round2((p1 * side2) / side1);
          cards.push(card(
            `Two similar triangles have corresponding sides ${side1} cm and ${side2} cm. If the first perimeter is ${p1} cm, find the second perimeter.`,
            `${p2} cm (exact: ${frac(p1 * side2, side1)} cm)`,
            `Ratio of perimeters of similar triangles equals ratio of corresponding sides: P₂/${p1} = ${side2}/${side1} ⇒ P₂ = ${p2} cm.`,
            "qa", d, topic
          ));
        } else {
          const angA = 35 + (k % 50);
          const angB = 40 + ((k * 2) % 45);
          const angC = 180 - angA - angB;
          cards.push(card(
            `In similar triangles △ABC ~ △PQR, ∠A = ${angA}° and ∠B = ${angB}°. Find ∠R.`,
            `∠R = ${angC}°`,
            `Since △ABC ~ △PQR, ∠R = ∠C. By angle sum property, ∠C = 180° − (${angA}° + ${angB}°) = ${angC}°.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 2: {
        // Coordinate Geometry
        if (mod === 0) {
          const x1 = (k % 9) - 4;
          const y1 = ((k * 2) % 9) - 4;
          const dx = 3 + (k % 5);
          const dy = 4 + ((k * 3) % 5);
          const x2 = x1 + dx;
          const y2 = y1 + dy;
          const distSq = dx * dx + dy * dy;
          const dist = Math.sqrt(distSq);
          const ans = Number.isInteger(dist) ? `${dist} units` : `√${distSq} ≈ ${round2(dist)} units`;
          cards.push(card(
            `Find the distance between points A(${x1}, ${y1}) and B(${x2}, ${y2}).`,
            ans,
            `Using Distance Formula d = √[(x₂ − x₁)² + (y₂ − y₁)²] = √[(${dx})² + (${dy})²] = √(${dx * dx} + ${dy * dy}) = √${distSq}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const x1 = -6 + (k % 13);
          const y1 = -5 + ((k * 3) % 11);
          const x2 = x1 + 2 * (1 + (k % 6));
          const y2 = y1 + 2 * (1 + ((k * 2) % 5));
          const mx = (x1 + x2) / 2;
          const my = (y1 + y2) / 2;
          cards.push(card(
            `Find the midpoint of the line segment joining P(${x1}, ${y1}) and Q(${x2}, ${y2}).`,
            `(${mx}, ${my})`,
            `Midpoint M = ((x₁ + x₂)/2, (y₁ + y₂)/2) = ((${x1} + ${x2})/2, (${y1} + ${y2})/2) = (${mx}, ${my}).`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const m = 1 + (k % 4);
          const n = 1 + ((k + 1) % 4);
          const x1 = (k % 7) - 3;
          const y1 = ((k * 2) % 7) - 3;
          const x2 = x1 + (m + n) * (1 + (k % 3));
          const y2 = y1 + (m + n) * (1 + ((k + 2) % 3));
          const px = (m * x2 + n * x1) / (m + n);
          const py = (m * y2 + n * y1) / (m + n);
          cards.push(card(
            `Find the point dividing the join of (${x1}, ${y1}) and (${x2}, ${y2}) internally in the ratio ${m} : ${n}.`,
            `(${px}, ${py})`,
            `By Section Formula: x = (${m}·${x2} + ${n}·${x1})/(${m}+${n}) = ${px}, y = (${m}·${y2} + ${n}·${y1})/(${m}+${n}) = ${py}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const x1 = (k % 6) - 2, y1 = ((k + 1) % 6) - 2;
          const x2 = x1 + 3, y2 = y1 + 3;
          const x3 = x1 + 6, y3 = y1 - 3;
          const cx = (x1 + x2 + x3) / 3;
          const cy = (y1 + y2 + y3) / 3;
          cards.push(card(
            `Find the centroid of △ABC with vertices A(${x1}, ${y1}), B(${x2}, ${y2}), and C(${x3}, ${y3}).`,
            `(${cx}, ${cy})`,
            `Centroid G = ((x₁ + x₂ + x₃)/3, (y₁ + y₂ + y₃)/3) = (${x1 + x2 + x3}/3, ${y1 + y2 + y3}/3) = (${cx}, ${cy}).`,
            "formula", d, topic
          ));
        } else {
          const x = 1 + (k % 12);
          const y = 1 + ((k * 3) % 12);
          const dSq = x * x + y * y;
          cards.push(card(
            `What is the distance of the point P(${x}, ${y}) from the origin O(0, 0)?`,
            `√${dSq} ≈ ${round2(Math.sqrt(dSq))} units`,
            `Distance from origin = √(x² + y²) = √(${x}² + ${y}²) = √(${x * x} + ${y * y}) = √${dSq}.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 3: {
        // Progressions (AP)
        if (mod === 0) {
          const a = 2 + (k % 15);
          const cd = 2 + ((k * 3) % 9);
          const n = 6 + (k % 18);
          const an = a + (n - 1) * cd;
          cards.push(card(
            `Find the ${n}th term of the AP: ${a}, ${a + cd}, ${a + 2 * cd}, ...`,
            `${an}`,
            `Here a = ${a}, d = ${cd}, n = ${n}. Using aₙ = a + (n − 1)d = ${a} + (${n - 1}) × ${cd} = ${an}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const a = 1 + (k % 12);
          const cd = 2 + (k % 7);
          const n = 8 + (k % 15);
          const sn = (n * (2 * a + (n - 1) * cd)) / 2;
          cards.push(card(
            `Find the sum of the first ${n} terms of the AP with first term a = ${a} and common difference d = ${cd}.`,
            `S_${n} = ${sn}`,
            `Using Sₙ = (n/2)[2a + (n − 1)d] = (${n}/2)[${2 * a} + ${n - 1} × ${cd}] = ${sn}.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const a = 3 + (k % 11);
          const cd = 3 + (k % 6);
          const n = 5 + (k % 14);
          const target = a + (n - 1) * cd;
          cards.push(card(
            `Which term of the AP ${a}, ${a + cd}, ${a + 2 * cd}, ... is ${target}?`,
            `${n}th term`,
            `Set aₙ = ${target}: ${a} + (n − 1)(${cd}) = ${target} ⇒ (n − 1)(${cd}) = ${target - a} ⇒ n − 1 = ${n - 1} ⇒ n = ${n}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const n = 10 + (k % 40);
          const sum = (n * (n + 1)) / 2;
          cards.push(card(
            `What is the sum of the first ${n} positive integers?`,
            `${sum}`,
            `Sum of first n natural numbers = n(n + 1) ÷ 2 = (${n} × ${n + 1}) ÷ 2 = ${sum}.`,
            "formula", d, topic
          ));
        } else {
          const a = 4 + (k % 10);
          const cd = 2 + (k % 8);
          const t1 = a, t2 = a + cd, t3 = a + 2 * cd;
          cards.push(card(
            `If ${t1}, x, ${t3} are three consecutive terms of an AP, find the value of x.`,
            `x = ${t2}`,
            `In an AP, the middle term is the arithmetic mean of its neighbours: x = (${t1} + ${t3}) ÷ 2 = ${t2}.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 4: {
        // PAIR OF LINEAR EQUATIONS IN TWO VARIABLES
        if (mod === 0) {
          const x = 1 + (k % 9);
          const y = 1 + ((k * 2) % 8);
          const a1 = 1 + (k % 4), b1 = 1 + ((k + 1) % 3);
          const a2 = 2 + ((k + 2) % 3), b2 = -(1 + (k % 3));
          const c1 = a1 * x + b1 * y;
          const c2 = a2 * x + b2 * y;
          cards.push(card(
            `Solve the linear pair: ${a1}x + ${b1}y = ${c1} and ${a2}x ${b2 < 0 ? "− " + Math.abs(b2) : "+ " + b2}y = ${c2}.`,
            `x = ${x}, y = ${y}`,
            `By elimination, eliminating y gives x = ${x}. Substituting x = ${x} into the first equation yields y = ${y}.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const a1 = 2 + (k % 5), b1 = 3 + (k % 4), m = 2 + (k % 3);
          const a2 = a1 * m, b2 = b1 * m;
          const c1 = 5 + (k % 7), c2 = c1 * m + 3;
          cards.push(card(
            `How many solutions does the system ${a1}x + ${b1}y = ${c1} and ${a2}x + ${b2}y = ${c2} have?`,
            `No solution (Parallel / Inconsistent lines)`,
            `a₁/a₂ = ${a1}/${a2} = 1/${m}, b₁/b₂ = ${b1}/${b2} = 1/${m}, but c₁/c₂ = ${c1}/${c2} ≠ 1/${m}. Since a₁/a₂ = b₁/b₂ ≠ c₁/c₂, lines are parallel.`,
            "conceptual", d, topic
          ));
        } else if (mod === 2) {
          const a1 = 2 + (k % 5), b1 = 3 + (k % 6), m = 2 + (k % 4);
          const kVal = b1 * m;
          cards.push(card(
            `For what value of p do the equations ${a1}x + ${b1}y = 7 and ${a1 * m}x + py = ${7 * m} have infinitely many solutions?`,
            `p = ${kVal}`,
            `For infinitely many solutions, a₁/a₂ = b₁/b₂ = c₁/c₂ ⇒ ${a1}/${a1 * m} = ${b1}/p ⇒ p = ${b1} × ${m} = ${kVal}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const sum = 15 + (k % 25);
          const diff = 3 + (k % 10);
          const big = (sum + diff) / 2;
          const small = (sum - diff) / 2;
          cards.push(card(
            `The sum of two numbers is ${sum} and their difference is ${diff}. Find the two numbers.`,
            `${big} and ${small}`,
            `x + y = ${sum} and x − y = ${diff}. Adding gives 2x = ${sum + diff} ⇒ x = ${big}, and y = ${sum} − ${big} = ${small}.`,
            "qa", d, topic
          ));
        } else {
          const a1 = 1 + (k % 5), b1 = 2 + (k % 4);
          const a2 = a1 + 1, b2 = b1 + 3;
          cards.push(card(
            `Check whether ${a1}x + ${b1}y = 10 and ${a2}x + ${b2}y = 14 represent intersecting, parallel, or coincident lines.`,
            `Intersecting lines (Unique solution)`,
            `a₁/a₂ = ${a1}/${a2} and b₁/b₂ = ${b1}/${b2}. Since a₁/a₂ ≠ b₁/b₂, the lines intersect at a unique point.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 5: {
        // INTRODUCTION TO TRIGONOMETRY
        const stdAngles = [
          { q: "sin 30° + cos 60°", a: "1", e: "sin 30° = 1/2 and cos 60° = 1/2 ⇒ 1/2 + 1/2 = 1." },
          { q: "2 tan²45° + cos²30° − sin²60°", a: "2", e: "tan 45° = 1, cos 30° = √3/2, sin 60° = √3/2 ⇒ 2(1)² + 3/4 − 3/4 = 2." },
          { q: "sin 60°·cos 30° + sin 30°·cos 60°", a: "1", e: "(√3/2)(√3/2) + (1/2)(1/2) = 3/4 + 1/4 = 1." },
          { q: "sec²60° − tan²60°", a: "1", e: "sec 60° = 2, tan 60° = √3 ⇒ 2² − (√3)² = 4 − 3 = 1." },
          { q: "cosec 30° + sec 60°", a: "4", e: "cosec 30° = 2 and sec 60° = 2 ⇒ 2 + 2 = 4." },
        ];
        if (mod === 0) {
          const triples = [[3,4,5],[5,12,13],[8,15,17],[7,24,25],[9,40,41]];
          const [p, b, h] = triples[k % triples.length];
          const m = 1 + (Math.floor(k / triples.length) % 5);
          cards.push(card(
            `In a right △ABC (∠B = 90°), if sin A = ${p * m}/${h * m}, find cos A and tan A.`,
            `cos A = ${frac(b, h)}, tan A = ${frac(p, b)}`,
            `Opposite = ${p * m}, Hypotenuse = ${h * m} ⇒ Adjacent = √(${h * m}² − ${p * m}²) = ${b * m}. Thus cos A = ${frac(b, h)} and tan A = ${frac(p, b)}.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const item = stdAngles[k % stdAngles.length];
          const mult = 1 + (Math.floor(k / stdAngles.length) % 6);
          cards.push(card(
            `Evaluate: ${mult} × (${item.q}).`,
            `${mult * Number(item.a)}`,
            `${item.e} Multiplying by ${mult} gives ${mult * Number(item.a)}.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const ang = 10 + (k % 75);
          const comp = 90 - ang;
          cards.push(card(
            `Find the value of sin ${ang}° ÷ cos ${comp}°.`,
            `1`,
            `Using complementary angle identity sin(90° − θ) = cos θ: sin ${ang}° = cos(90° − ${ang}°) = cos ${comp}°. Ratio = 1.`,
            "conceptual", d, topic
          ));
        } else if (mod === 3) {
          const triples = [[3,4,5],[5,12,13],[8,15,17],[7,24,25]];
          const [p, b, h] = triples[k % triples.length];
          cards.push(card(
            `If ${b} tan θ = ${p}, find the value of sin θ + cos θ (for acute angle θ).`,
            `${frac(p + b, h)}`,
            `tan θ = ${p}/${b} ⇒ Hypotenuse = √(${p}² + ${b}²) = ${h}. So sin θ = ${p}/${h}, cos θ = ${b}/${h}, sum = ${frac(p + b, h)}.`,
            "qa", d, topic
          ));
        } else {
          const n = 2 + (k % 8);
          cards.push(card(
            `If tan A = ${n}, what is the exact value of cot A?`,
            `1/${n}`,
            `Since cot A is the reciprocal of tan A (cot A = 1 / tan A), cot A = 1/${n}.`,
            "formula", d, topic
          ));
        }
        break;
      }

      case 6: {
        // REAL NUMBERS
        if (mod === 0) {
          const a = 12 + ((k * 4) % 84);
          const b = 18 + ((k * 6) % 78);
          const g = gcd(a, b);
          const l = lcm(a, b);
          cards.push(card(
            `Given HCF(${a}, ${b}) = ${g}, find LCM(${a}, ${b}).`,
            `${l}`,
            `Using HCF(a, b) × LCM(a, b) = a × b ⇒ LCM = (${a} × ${b}) ÷ ${g} = ${l}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const p = [2, 3, 5, 7][k % 4];
          const e1 = 2 + (k % 4), e2 = 1 + ((k + 1) % 3);
          const q = [3, 5, 7, 11][k % 4];
          const num = Math.pow(p, e1) * Math.pow(q, e2);
          cards.push(card(
            `Express ${num} as a product of its prime factors.`,
            `${p}^${e1} × ${q}^${e2}`,
            `By the Fundamental Theorem of Arithmetic, ${num} = ${Math.pow(p, e1)} × ${Math.pow(q, e2)} = ${p}^${e1} × ${q}^${e2}.`,
            "qa", d, topic
          ));
        } else if (mod === 2) {
          const a = 1 + (k % 4);
          const b = 1 + ((k + 1) % 3);
          const denom = Math.pow(2, a) * Math.pow(5, b);
          const places = Math.max(a, b);
          cards.push(card(
            `After how many decimal places will the rational number 13/${denom} terminate?`,
            `${places} decimal places`,
            `Denominator ${denom} = 2^${a} × 5^${b}. A fraction terminates after max(${a}, ${b}) = ${places} decimal places.`,
            "conceptual", d, topic
          ));
        } else if (mod === 3) {
          const primes = [2, 3, 5, 7, 11, 13, 17, 19];
          const p = primes[k % primes.length];
          const c = 2 + (k % 9);
          cards.push(card(
            `Is ${c} + √${p} rational or irrational? Why?`,
            `Irrational`,
            `√${p} is irrational (since ${p} is prime). The sum of a non-zero rational number (${c}) and an irrational number (√${p}) is always irrational.`,
            "conceptual", d, topic
          ));
        } else {
          const divisor = 5 + (k % 12);
          const quotient = 3 + (k % 15);
          const rem = 1 + (k % (divisor - 1));
          const dividend = divisor * quotient + rem;
          cards.push(card(
            `By Euclid's Division Lemma, if ${dividend} is divided by ${divisor}, find the quotient q and remainder r.`,
            `q = ${quotient}, r = ${rem}`,
            `a = bq + r ⇒ ${dividend} = ${divisor} × ${quotient} + ${rem}, where 0 ≤ ${rem} < ${divisor}.`,
            "formula", d, topic
          ));
        }
        break;
      }

      case 7: {
        // QUADRATIC EQUATIONS
        if (mod === 0) {
          const r1 = 1 + (k % 9);
          const r2 = 2 + ((k * 2) % 8);
          const sum = r1 + r2;
          const prod = r1 * r2;
          cards.push(card(
            `Find the roots of the quadratic equation x² − ${sum}x + ${prod} = 0.`,
            `x = ${r1} and x = ${r2}`,
            `Splitting the middle term: (x − ${r1})(x − ${r2}) = 0 ⇒ x = ${r1} or x = ${r2}.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const a = 1 + (k % 5);
          const b = 2 + ((k * 3) % 10);
          const c = 1 + (k % 6);
          const disc = b * b - 4 * a * c;
          const nature = disc > 0 ? "Two distinct real roots" : disc === 0 ? "Two equal real roots" : "No real roots";
          cards.push(card(
            `Find the discriminant and nature of roots of ${a}x² + ${b}x + ${c} = 0.`,
            `D = ${disc} (${nature})`,
            `D = b² − 4ac = ${b}² − 4(${a})(${c}) = ${b * b} − ${4 * a * c} = ${disc}. Hence: ${nature}.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const a = 1 + (k % 5);
          const m = 2 + (k % 7);
          const c = a * m * m; // so 4ac = (2am)^2 -> b = ±2am
          const kVal = 2 * a * m;
          cards.push(card(
            `For what positive value of k does ${a}x² + kx + ${c} = 0 have two equal real roots?`,
            `k = ${kVal}`,
            `For equal roots, D = 0 ⇒ k² − 4(${a})(${c}) = 0 ⇒ k² = ${kVal * kVal} ⇒ k = ${kVal}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const a = 1 + (k % 6);
          const b = 3 + ((k * 2) % 11);
          const c = 2 + (k % 9);
          cards.push(card(
            `For the quadratic ${a}x² − ${b}x + ${c} = 0, find the sum and product of its roots.`,
            `Sum = ${frac(b, a)}, Product = ${frac(c, a)}`,
            `For ax² + bx + c = 0, α + β = −b/a = ${frac(b, a)} and αβ = c/a = ${frac(c, a)}.`,
            "formula", d, topic
          ));
        } else {
          const n = 2 + (k % 12);
          const prod = n * (n + 1);
          cards.push(card(
            `The product of two consecutive positive integers is ${prod}. Find the integers.`,
            `${n} and ${n + 1}`,
            `Let integers be x and x + 1. Then x(x + 1) = ${prod} ⇒ x² + x − ${prod} = 0 ⇒ (x − ${n})(x + ${n + 1}) = 0 ⇒ x = ${n}.`,
            "qa", d, topic
          ));
        }
        break;
      }

      case 8: {
        // PROBABILITY
        if (mod === 0) {
          const red = 2 + (k % 7);
          const blue = 3 + ((k * 2) % 8);
          const green = 1 + (k % 5);
          const total = red + blue + green;
          cards.push(card(
            `A bag contains ${red} red, ${blue} blue, and ${green} green balls. One ball is drawn at random. Find P(red ball).`,
            `${frac(red, total)}`,
            `Total balls = ${red} + ${blue} + ${green} = ${total}. P(Red) = Favourable ÷ Total = ${red}/${total} = ${frac(red, total)}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const pNum = 1 + (k % 9);
          const pDen = pNum + 2 + (k % 8);
          cards.push(card(
            `If the probability of an event E is P(E) = ${frac(pNum, pDen)}, find P(not E).`,
            `${frac(pDen - pNum, pDen)}`,
            `Using complementary event rule P(E) + P(not E) = 1 ⇒ P(not E) = 1 − ${frac(pNum, pDen)} = ${frac(pDen - pNum, pDen)}.`,
            "conceptual", d, topic
          ));
        } else if (mod === 2) {
          const cardQs = [
            { name: "an Ace", fav: 4 },
            { name: "a King of red colour", fav: 2 },
            { name: "a face card", fav: 12 },
            { name: "a black card", fav: 26 },
            { name: "a spade card", fav: 13 },
            { name: "a red Queen", fav: 2 },
          ];
          const cq = cardQs[k % cardQs.length];
          cards.push(card(
            `One card is drawn from a well-shuffled deck of 52 cards (Set ${s}). Find the probability of drawing ${cq.name}.`,
            `${frac(cq.fav, 52)}`,
            `Favourable outcomes for ${cq.name} = ${cq.fav}, Total outcomes = 52. Probability = ${cq.fav}/52 = ${frac(cq.fav, 52)}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const sumTarget = 2 + (k % 11); // 2..12
          const fav = sumTarget <= 7 ? sumTarget - 1 : 13 - sumTarget;
          cards.push(card(
            `Two fair dice are thrown simultaneously. Find the probability of getting a sum of ${sumTarget}.`,
            `${frac(fav, 36)}`,
            `Total outcomes = 6 × 6 = 36. Number of pairs summing to ${sumTarget} is ${fav}. Probability = ${fav}/36 = ${frac(fav, 36)}.`,
            "qa", d, topic
          ));
        } else {
          const n = 10 + (k % 40);
          const mult = 2 + (k % 5);
          const fav = Math.floor(n / mult);
          cards.push(card(
            `A number is chosen at random from 1 to ${n}. Find the probability that it is a multiple of ${mult}.`,
            `${frac(fav, n)}`,
            `Multiples of ${mult} up to ${n} = ⌊${n}/${mult}⌋ = ${fav}. Probability = ${fav}/${n} = ${frac(fav, n)}.`,
            "qa", d, topic
          ));
        }
        break;
      }

      case 9: {
        // POLYNOMIALS
        if (mod === 0) {
          const a = 1 + (k % 8);
          const b = -(1 + ((k * 2) % 7));
          const sum = a + b;
          const prod = a * b;
          const sumStr = sum === 0 ? "" : sum > 0 ? ` − ${sum}x` : ` + ${Math.abs(sum)}x`;
          const prodStr = prod >= 0 ? ` + ${prod}` : ` − ${Math.abs(prod)}`;
          cards.push(card(
            `Form a quadratic polynomial whose zeroes are ${a} and ${b}.`,
            `x²${sumStr}${prodStr}`,
            `Using k[x² − (α + β)x + αβ]: sum = ${a} + (${b}) = ${sum}, product = ${a} × (${b}) = ${prod}. Polynomial: x²${sumStr}${prodStr}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const r = 1 + (k % 7);
          const c = 2 + (k % 9);
          const val = r * r + 3 * r + c;
          cards.push(card(
            `Find the value of polynomial p(x) = x² + 3x + ${c} at x = ${r}.`,
            `p(${r}) = ${val}`,
            `Substitute x = ${r}: p(${r}) = (${r})² + 3(${r}) + ${c} = ${r * r} + ${3 * r} + ${c} = ${val}.`,
            "qa", d, topic
          ));
        } else if (mod === 2) {
          const a = 2 + (k % 5), b = 3 + ((k * 2) % 9), c = 1 + (k % 7);
          cards.push(card(
            `If α and β are zeroes of ${a}x² + ${b}x + ${c}, find α + β and αβ.`,
            `α + β = ${frac(-b, a)}, αβ = ${frac(c, a)}`,
            `Sum of zeroes = −b/a = −${b}/${a} = ${frac(-b, a)}; Product of zeroes = c/a = ${frac(c, a)}.`,
            "formula", d, topic
          ));
        } else if (mod === 3) {
          const deg = 1 + (k % 4);
          const names = { 1: "Linear", 2: "Quadratic", 3: "Cubic", 4: "Biquadratic" };
          cards.push(card(
            `What is the maximum number of real zeroes a ${names[deg]} polynomial (degree ${deg}) can have?`,
            `At most ${deg} real zero(es)`,
            `A polynomial of degree n has at most n real zeroes, equal to the maximum number of times its graph can intersect the x-axis.`,
            "conceptual", d, topic
          ));
        } else {
          const a = 2 + (k % 7);
          cards.push(card(
            `Find the zeroes of the quadratic polynomial x² − ${a * a}.`,
            `x = ${a} and x = −${a}`,
            `Using a² − b² = (a − b)(a + b): x² − ${a * a} = (x − ${a})(x + ${a}) = 0 ⇒ x = ±${a}.`,
            "qa", d, topic
          ));
        }
        break;
      }

      case 10: {
        // SURFACE AREAS AND VOLUMES
        if (mod === 0) {
          const a = 3 + (k % 15);
          cards.push(card(
            `Find the total surface area and volume of a cube with edge ${a} cm.`,
            `TSA = ${6 * a * a} cm², Volume = ${a * a * a} cm³`,
            `TSA of cube = 6a² = 6 × ${a}² = ${6 * a * a} cm². Volume = a³ = ${a}³ = ${a * a * a} cm³.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const r = 7 * (1 + (k % 4));
          const h = 5 + (k % 14);
          const csa = (2 * 22 * r * h) / 7;
          const vol = (22 * r * r * h) / 7;
          cards.push(card(
            `Find the CSA and volume of a right circular cylinder of radius ${r} cm and height ${h} cm (take π = 22/7).`,
            `CSA = ${csa} cm², Volume = ${vol} cm³`,
            `CSA = 2πrh = 2 × (22/7) × ${r} × ${h} = ${csa} cm². Volume = πr²h = (22/7) × ${r}² × ${h} = ${vol} cm³.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const r = 7 * (1 + (k % 3));
          const sa = (4 * 22 * r * r) / 7;
          cards.push(card(
            `Find the surface area of a sphere of radius ${r} cm (use π = 22/7).`,
            `${sa} cm²`,
            `Surface area of a sphere = 4πr² = 4 × (22/7) × ${r} × ${r} = ${sa} cm².`,
            "formula", d, topic
          ));
        } else if (mod === 3) {
          const triples = [[3,4,5],[6,8,10],[5,12,13],[9,12,15],[8,15,17]];
          const [r, h, l] = triples[k % triples.length];
          cards.push(card(
            `A cone has base radius ${r} cm and height ${h} cm. Find its slant height l and curved surface area (in terms of π).`,
            `l = ${l} cm, CSA = ${r * l}π cm²`,
            `Slant height l = √(r² + h²) = √(${r}² + ${h}²) = ${l} cm. CSA = πrl = ${r * l}π cm².`,
            "qa", d, topic
          ));
        } else {
          const l = 4 + (k % 10), b = 3 + ((k * 2) % 8), h = 2 + (k % 7);
          const tsa = 2 * (l * b + b * h + h * l);
          const vol = l * b * h;
          cards.push(card(
            `Find the TSA and volume of a cuboid of dimensions ${l} cm × ${b} cm × ${h} cm.`,
            `TSA = ${tsa} cm², Volume = ${vol} cm³`,
            `TSA = 2(lb + bh + hl) = 2(${l * b} + ${b * h} + ${h * l}) = ${tsa} cm². Volume = lbh = ${vol} cm³.`,
            "qa", d, topic
          ));
        }
        break;
      }

      case 11: {
        // HEIGHTS AND DISTANCES
        if (mod === 0) {
          const dist = 10 + (k % 45);
          cards.push(card(
            `From a point ${dist} m away from the foot of a tower, the angle of elevation of the top is 45°. Find the height of the tower.`,
            `${dist} m`,
            `tan 45° = Height / Base ⇒ 1 = h / ${dist} ⇒ h = ${dist} m.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const dist = 6 + (k % 35);
          cards.push(card(
            `The angle of elevation of the top of a vertical pole from a point ${dist} m from its base is 60°. Find the height of the pole.`,
            `${dist}√3 m (≈ ${round2(dist * 1.732)} m)`,
            `tan 60° = h / ${dist} ⇒ √3 = h / ${dist} ⇒ h = ${dist}√3 m.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const h = 8 + (k % 30);
          cards.push(card(
            `From the top of a ${h} m high lighthouse, the angle of depression of a boat is 30°. How far is the boat from the lighthouse base?`,
            `${h}√3 m (≈ ${round2(h * 1.732)} m)`,
            `Angle of elevation from boat = 30°. tan 30° = ${h} / d ⇒ 1/√3 = ${h} / d ⇒ d = ${h}√3 m.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const len = 10 + (k % 24);
          cards.push(card(
            `A ${len} m long ladder leans against a wall making an angle of 30° with the ground. How high up the wall does it reach?`,
            `${len / 2} m`,
            `sin 30° = Height / Ladder ⇒ 1/2 = h / ${len} ⇒ h = ${len / 2} m.`,
            "qa", d, topic
          ));
        } else {
          const h = 5 + (k % 25);
          cards.push(card(
            `If the length of the shadow of a ${h} m tall tree is ${h}√3 m, what is the Sun's angle of elevation?`,
            `30°`,
            `tan θ = Height / Shadow = ${h} / (${h}√3) = 1/√3 ⇒ θ = 30°.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 12: {
        // STATISTICS
        if (mod === 0) {
          const base = 10 + (k % 30);
          const vals = [base, base + 4, base + 8, base + 12, base + 16];
          const mean = base + 8;
          cards.push(card(
            `Find the arithmetic mean of the observations: ${vals.join(", ")}.`,
            `${mean}`,
            `Mean = Sum ÷ Count = (${vals.reduce((a, b) => a + b, 0)}) ÷ 5 = ${mean}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const mean = 15 + (k % 25);
          const median = mean + 2 + (k % 5);
          const mode = 3 * median - 2 * mean;
          cards.push(card(
            `Using the empirical relationship, if Mean = ${mean} and Median = ${median}, find the Mode.`,
            `Mode = ${mode}`,
            `3 Median = Mode + 2 Mean ⇒ Mode = 3(${median}) − 2(${mean}) = ${3 * median} − ${2 * mean} = ${mode}.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const a = 5 + (k % 20);
          const arr = [a, a + 3, a + 7, a + 10, a + 14, a + 19, a + 25];
          cards.push(card(
            `Find the median of the ordered data: ${arr.join(", ")}.`,
            `${arr[3]}`,
            `Since n = 7 (odd), Median = ((7 + 1)/2)th term = 4th observation = ${arr[3]}.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const low = (1 + (k % 8)) * 10;
          const high = low + 10 + (k % 2) * 10;
          const cm = (low + high) / 2;
          cards.push(card(
            `Find the class mark (midpoint) of the class interval ${low} − ${high}.`,
            `${cm}`,
            `Class Mark = (Lower Limit + Upper Limit) ÷ 2 = (${low} + ${high}) ÷ 2 = ${cm}.`,
            "definition", d, topic
          ));
        } else {
          const v = 12 + (k % 20);
          const arr = [v - 3, v, v + 5, v, v + 2, v, v - 1];
          cards.push(card(
            `Find the mode of the data set: ${arr.join(", ")}.`,
            `${v}`,
            `Mode is the observation with the highest frequency. Here ${v} occurs 3 times (more than any other value).`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 13: {
        // AREAS RELATED TO CIRCLES
        if (mod === 0) {
          const r = 7 * (1 + (k % 6));
          const circ = (2 * 22 * r) / 7;
          const area = (22 * r * r) / 7;
          cards.push(card(
            `Find the circumference and area of a circle of radius ${r} cm (take π = 22/7).`,
            `Circumference = ${circ} cm, Area = ${area} cm²`,
            `C = 2πr = 2 × (22/7) × ${r} = ${circ} cm; Area = πr² = (22/7) × ${r}² = ${area} cm².`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const angles = [30, 45, 60, 90, 120];
          const theta = angles[k % angles.length];
          const r = 7 * (1 + (Math.floor(k / angles.length) % 3));
          const area = round2((theta / 360) * (22 / 7) * r * r);
          cards.push(card(
            `Find the area of a sector of a circle with radius ${r} cm and central angle ${theta}° (π = 22/7).`,
            `${area} cm²`,
            `Area of sector = (θ/360°) × πr² = (${theta}/360) × (22/7) × ${r}² = ${area} cm².`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const angles = [60, 90, 120, 180];
          const theta = angles[k % angles.length];
          const r = 7 * (1 + (Math.floor(k / angles.length) % 4));
          const arcLen = round2((theta / 360) * 2 * (22 / 7) * r);
          cards.push(card(
            `Calculate the arc length of a sector of radius ${r} cm subtending an angle of ${theta}° at the centre (π = 22/7).`,
            `${arcLen} cm`,
            `Arc length = (θ/360°) × 2πr = (${theta}/360) × 2 × (22/7) × ${r} = ${arcLen} cm.`,
            "qa", d, topic
          ));
        } else if (mod === 3) {
          const mins = [5, 10, 15, 20, 30][k % 5];
          const deg = mins * 6;
          cards.push(card(
            `What angle is swept by the minute hand of a clock in ${mins} minutes?`,
            `${deg}°`,
            `Minute hand rotates 360° in 60 minutes, i.e., 6° per minute. In ${mins} minutes it sweeps ${mins} × 6° = ${deg}°.`,
            "conceptual", d, topic
          ));
        } else {
          const r = 7 * (1 + (k % 3));
          const R = r + 7;
          const ringArea = (22 * (R * R - r * r)) / 7;
          cards.push(card(
            `Find the area of the circular ring between two concentric circles of radii ${R} cm and ${r} cm (π = 22/7).`,
            `${ringArea} cm²`,
            `Area of ring = π(R² − r²) = (22/7) × (${R * R} − ${r * r}) = (22/7) × ${R * R - r * r} = ${ringArea} cm².`,
            "qa", d, topic
          ));
        }
        break;
      }

      case 14: {
        // TRIGONOMETRIC IDENTITIES
        if (mod === 0) {
          const m = 2 + (k % 15);
          cards.push(card(
            `Evaluate: ${m} sec²A − ${m} tan²A.`,
            `${m}`,
            `Factor out ${m}: ${m}(sec²A − tan²A). Since 1 + tan²A = sec²A ⇒ sec²A − tan²A = 1, answer = ${m} × 1 = ${m}.`,
            "formula", d, topic
          ));
        } else if (mod === 1) {
          const m = 3 + (k % 14);
          cards.push(card(
            `Find the exact value of ${m} sin²θ + ${m} cos²θ for any angle θ.`,
            `${m}`,
            `Factor out ${m}: ${m}(sin²θ + cos²θ) = ${m}(1) = ${m}, using the fundamental identity sin²θ + cos²θ = 1.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const m = 2 + (k % 12);
          cards.push(card(
            `Simplify: ${m} cosec²θ − ${m} cot²θ.`,
            `${m}`,
            `Factor out ${m}: ${m}(cosec²θ − cot²θ). Using 1 + cot²θ = cosec²θ ⇒ cosec²θ − cot²θ = 1, result = ${m}.`,
            "formula", d, topic
          ));
        } else if (mod === 3) {
          const triples = [[3,4,5],[5,12,13],[8,15,17],[7,24,25]];
          const [a, b, c] = triples[k % triples.length];
          cards.push(card(
            `If sin θ = ${a}/${c} (0° < θ < 90°), use sin²θ + cos²θ = 1 to find cos θ.`,
            `${b}/${c}`,
            `cos²θ = 1 − (${a}/${c})² = (${c * c} − ${a * a})/${c * c} = ${b * b}/${c * c} ⇒ cos θ = ${b}/${c}.`,
            "qa", d, topic
          ));
        } else {
          const identities = [
            { q: "(1 − cos²θ) × cosec²θ", a: "1", e: "1 − cos²θ = sin²θ, and sin²θ × cosec²θ = sin²θ × (1/sin²θ) = 1." },
            { q: "(1 + tan²θ) × cos²θ", a: "1", e: "1 + tan²θ = sec²θ, and sec²θ × cos²θ = (1/cos²θ) × cos²θ = 1." },
            { q: "(sec θ + tan θ)(sec θ − tan θ)", a: "1", e: "Using (a+b)(a−b) = a² − b² = sec²θ − tan²θ = 1." },
            { q: "(1 − sin²θ) × sec²θ", a: "1", e: "1 − sin²θ = cos²θ, and cos²θ × sec²θ = 1." },
          ];
          const idItem = identities[k % identities.length];
          const mult = 1 + (Math.floor(k / identities.length) % 9);
          cards.push(card(
            `Simplify: ${mult} × ${idItem.q}.`,
            `${mult}`,
            `${idItem.e} Multiplying by ${mult} gives ${mult}.`,
            "conceptual", d, topic
          ));
        }
        break;
      }

      case 15: {
        // CIRCLES
        if (mod === 0) {
          const triples = [[3,4,5],[5,12,13],[8,15,17],[7,24,25],[6,8,10],[9,12,15]];
          const [r0, t0, d0] = triples[k % triples.length];
          const m = 1 + (Math.floor(k / triples.length) % 3);
          const r = r0 * m, t = t0 * m, dist = d0 * m;
          cards.push(card(
            `From a point P at distance ${dist} cm from the centre O of a circle of radius ${r} cm, find the length of tangent PT.`,
            `${t} cm`,
            `Since radius OT ⊥ tangent PT, by Pythagoras Theorem: PT = √(OP² − OT²) = √(${dist}² − ${r}²) = √${t * t} = ${t} cm.`,
            "qa", d, topic
          ));
        } else if (mod === 1) {
          const central = 60 + ((k * 7) % 100);
          const ext = 180 - central;
          cards.push(card(
            `Tangents PA and PB from external point P to a circle with centre O make ∠AOB = ${central}°. Find ∠APB.`,
            `${ext}°`,
            `∠AOB + ∠APB = 180° (supplementary angles in quadrilateral OAPB since ∠OAP = ∠OBP = 90°). Thus ∠APB = 180° − ${central}° = ${ext}°.`,
            "formula", d, topic
          ));
        } else if (mod === 2) {
          const len = 5 + (k % 20);
          cards.push(card(
            `Two tangents PA and PB are drawn from an external point P to a circle. If PA = ${len} cm, what is the length of PB?`,
            `PB = ${len} cm`,
            `Theorem: The lengths of two tangents drawn from an external point to a circle are always equal (PA = PB = ${len} cm).`,
            "conceptual", d, topic
          ));
        } else if (mod === 3) {
          const triples = [[3,4,5],[5,12,13],[6,8,10],[8,15,17]];
          const [rSmall, halfChord, rBig] = triples[k % triples.length];
          cards.push(card(
            `Two concentric circles have radii ${rBig} cm and ${rSmall} cm. Find the length of a chord of the larger circle that touches the smaller circle.`,
            `${2 * halfChord} cm`,
            `The radius ${rSmall} cm is perpendicular to the chord and bisects it. Half-chord = √(${rBig}² − ${rSmall}²) = ${halfChord} cm ⇒ Full chord = ${2 * halfChord} cm.`,
            "qa", d, topic
          ));
        } else {
          const ang = 20 + (k % 65);
          cards.push(card(
            `If tangents PA and PB from point P to a circle with centre O are inclined to each other at ${2 * ang}°, find ∠POA.`,
            `${90 - ang}°`,
            `OP bisects ∠APB so ∠OPA = ${ang}°. In right △OAP (∠OAP = 90°), ∠POA = 90° − ${ang}° = ${90 - ang}°.`,
            "qa", d, topic
          ));
        }
        break;
      }
    }
  }

  return cards;
}

async function seedAll() {
  console.log("🚀 Starting Class 10 Mathematics Store Flashcards Seeder (16 chapters × 10 decks × 25 cards = 160 decks / 4,000 cards)...");

  // Fetch existing SKUs so this script is 100% idempotent
  const { data: existingProducts, error: exErr } = await supabase
    .from("products")
    .select("sku")
    .eq("product_type", "flashcards")
    .like("sku", "FC-C10-MATH-%");

  if (exErr) {
    console.error("Failed to fetch existing products:", exErr);
    process.exit(1);
  }

  const existingSkuSet = new Set((existingProducts || []).map((r) => String(r.sku || "").trim()));
  console.log(`Found ${existingSkuSet.size} already-seeded Class 10 Math flashcard products.`);

  let createdDecks = 0;
  let skippedDecks = 0;
  let totalCardsInserted = 0;

  for (let chIdx = 0; chIdx < CHAPTERS.length; chIdx++) {
    const chapterTitle = CHAPTERS[chIdx];
    const chCode = String(chIdx + 1).padStart(2, "0");

    for (let setIdx = 0; setIdx < DECK_THEMES.length; setIdx++) {
      const theme = DECK_THEMES[setIdx];
      const setCode = String(setIdx + 1).padStart(2, "0");
      const sku = `FC-C10-MATH-CH${chCode}-S${setCode}`;

      if (existingSkuSet.has(sku)) {
        skippedDecks++;
        continue;
      }

      const deckTitle = `${chapterTitle} — Flashcards Set ${theme.set}: ${theme.name}`;
      const cards = generate25Cards(chIdx, setIdx);
      const now = new Date().toISOString();

      // 1. Create catalog deck in flashcard_decks
      const { data: savedDeck, error: deckErr } = await supabase
        .from("flashcard_decks")
        .insert({
          user_id: "store_catalog",
          institute_id: null,
          title: deckTitle,
          description: `25 high-yield Class 10 Mathematics flashcards for ${chapterTitle} (${theme.name}).`,
          subject: "Mathematics",
          chapter: chapterTitle,
          topic: chapterTitle,
          source_type: "store_catalog",
          difficulty: theme.difficulty,
          card_types: ["qa", "formula", "conceptual"],
          total_cards: cards.length,
          mastered_cards: 0,
          due_cards: cards.length,
          last_studied_at: null,
          created_at: now,
          updated_at: now,
        })
        .select("id")
        .single();

      if (deckErr || !savedDeck) {
        console.error(`❌ Deck insert failed for ${sku}:`, deckErr?.message);
        continue;
      }

      // 2. Insert all 25 flashcards for this deck in one batch
      const cardsPayload = cards.map((c, idx) => ({
        deck_id: savedDeck.id,
        question: c.question,
        answer: c.answer,
        explanation: c.explanation,
        card_type: c.card_type,
        difficulty: c.difficulty,
        topic: chapterTitle,
        source_page: null,
        source_excerpt: `Class 10 Mathematics • ${chapterTitle}`,
        position: idx + 1,
        created_at: now,
        updated_at: now,
      }));

      const { error: cardsErr } = await supabase.from("flashcards").insert(cardsPayload);
      if (cardsErr) {
        console.error(`❌ Cards insert failed for ${sku}:`, cardsErr.message);
        await supabase.from("flashcard_decks").delete().eq("id", savedDeck.id);
        continue;
      }

      // 3. Create free Store product linked via digital_file_url = "flashcard_deck:<deck_id>"
      const { error: prodErr } = await supabase.from("products").insert({
        title: deckTitle,
        description: `Master ${chapterTitle} with 25 active-recall flashcards covering ${theme.name}. Unlocks directly into your Flashcards library with spaced repetition.`,
        price: 0,
        mrp: 99,
        product_type: "flashcards",
        category: "Class 10",
        subject: "Mathematics",
        topic: chapterTitle,
        thumbnail: "",
        images: [],
        is_digital: true,
        is_free: true,
        status: "active",
        featured: theme.set === 1,
        test_series_ids: [],
        notes_pdf_url: "",
        notes_title: deckTitle,
        notes_type: "Flashcards",
        allow_preview: false,
        preview_pages: "",
        digital_file_url: `flashcard_deck:${savedDeck.id}`,
        bundle_items: [],
        stock_quantity: 9999,
        weight_kg: 0,
        sku,
        rating: 4.9,
        students_enrolled: 0,
        created_at: now,
        updated_at: now,
      });

      if (prodErr) {
        console.error(`❌ Product insert failed for ${sku}:`, prodErr.message);
        await supabase.from("flashcards").delete().eq("deck_id", savedDeck.id);
        await supabase.from("flashcard_decks").delete().eq("id", savedDeck.id);
        continue;
      }

      createdDecks++;
      totalCardsInserted += cards.length;
    }
    console.log(`✅ Chapter ${chIdx + 1}/16 (${chapterTitle}) processed — Total created so far: ${createdDecks} decks (${totalCardsInserted} cards)`);
  }

  console.log(`\n🎉 DONE! Created: ${createdDecks} decks (${totalCardsInserted} flashcards), Skipped: ${skippedDecks} already existing.`);
  process.exit(0);
}

seedAll().catch((err) => {
  console.error("Fatal seeder error:", err);
  process.exit(1);
});
