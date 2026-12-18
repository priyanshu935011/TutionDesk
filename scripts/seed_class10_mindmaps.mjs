import "dotenv/config";
import { supabase } from "../src/utils/supabase.js";
import { SCIENCE_CHAPTERS, COMPUTER_CHAPTERS } from "./class10_flashcards_data/science_computer.mjs";
import { SOCIAL_SCIENCE_CHAPTERS, HOME_SCIENCE_CHAPTERS } from "./class10_flashcards_data/social_home_science.mjs";
import { ENGLISH_CHAPTERS } from "./class10_flashcards_data/english.mjs";

const MATH_CHAPTERS = [
  {
    topic: "ARITHMETIC",
    facts: [
      ["HCF & LCM Relation", "HCF(a, b) × LCM(a, b) = a × b for any two positive integers"],
      ["Simple Interest", "SI = (P × R × T) / 100; Amount A = P + SI"],
      ["Compound Interest", "A = P(1 + R/100)ⁿ; CI = A − P"],
      ["Profit & Loss", "Profit% = (Profit / CP) × 100; Loss% = (Loss / CP) × 100"],
      ["Discount Formula", "Discount = MP − SP; Discount% = (Discount / MP) × 100"],
      ["Ratio & Proportion", "If a:b :: c:d then ad = bc (Product of extremes = Product of means)"],
      ["Speed, Distance, Time", "Speed = Distance / Time; 1 m/s = 18/5 km/h"],
      ["Average / Mean", "Average = Sum of all observations ÷ Total number of observations"],
      ["Percentage Change", "% Change = ((New − Original) / Original) × 100"],
      ["Unitary Method", "Find value of 1 unit first, then multiply/divide for required units"],
      ["Direct Variation", "x ∝ y ⇒ x₁/y₁ = x₂/y₂"],
      ["Inverse Variation", "x ∝ 1/y ⇒ x₁y₁ = x₂y₂"],
    ],
  },
  {
    topic: "TRIANGLES",
    facts: [
      ["Basic Proportionality Theorem (Thales)", "Line parallel to one side of a triangle divides the other two sides in the same ratio: AD/DB = AE/EC"],
      ["Converse of BPT", "If a line divides two sides of a triangle in the same ratio, it is parallel to the third side"],
      ["AAA / AA Similarity Criterion", "Two triangles are similar if their corresponding angles are equal (two equal angles suffice)"],
      ["SSS Similarity Criterion", "Triangles are similar if all three pairs of corresponding sides are proportional"],
      ["SAS Similarity Criterion", "Triangles are similar if one angle is equal and sides including these angles are proportional"],
      ["Ratio of Areas of Similar Triangles", "ar(△ABC) / ar(△DEF) = (AB/DE)² = (BC/EF)² = (AC/DF)²"],
      ["Ratio of Perimeters", "Perimeter(△ABC) / Perimeter(△DEF) = AB/DE = ratio of corresponding medians & altitudes"],
      ["Pythagoras Theorem", "In a right triangle, Hypotenuse² = Base² + Perpendicular² (c² = a² + b²)"],
      ["Converse of Pythagoras Theorem", "If square of one side equals sum of squares of other two sides, angle opposite first side is 90°"],
      ["Altitude to Hypotenuse Property", "Perpendicular from right vertex to hypotenuse divides triangle into two triangles similar to the whole and to each other"],
      ["Congruent vs Similar", "All congruent triangles are similar (scale factor = 1), but similar triangles need not be congruent"],
      ["Midpoint Theorem", "Line joining midpoints of two sides is parallel to the third side and half its length"],
    ],
  },
  {
    topic: "Coordinate Geometry",
    facts: [
      ["Distance Formula", "d = √[(x₂ − x₁)² + (y₂ − y₁)²]"],
      ["Distance from Origin", "Distance of P(x, y) from O(0, 0) is √(x² + y²)"],
      ["Section Formula (Internal)", "P(x, y) = ((m₁x₂ + m₂x₁)/(m₁ + m₂), (m₁y₂ + m₂y₁)/(m₁ + m₂))"],
      ["Midpoint Formula", "M = ((x₁ + x₂)/2, (y₁ + y₂)/2) — special case m₁:m₂ = 1:1"],
      ["Centroid of Triangle", "G = ((x₁ + x₂ + x₃)/3, (y₁ + y₂ + y₃)/3)"],
      ["Area of Triangle", "½ |x₁(y₂ − y₃) + x₂(y₃ − y₁) + x₃(y₁ − y₂)|"],
      ["Collinearity Condition", "Three points A, B, C are collinear if Area(△ABC) = 0 or AB + BC = AC"],
      ["Points on Axes", "Any point on x-axis is (x, 0); any point on y-axis is (0, y)"],
      ["Ratio k : 1 Shortcut", "Use ratio k:1 when finding the ratio in which a point divides a segment"],
      ["Quadrilateral Tests", "Square: 4 equal sides & equal diagonals; Rhombus: 4 equal sides, unequal diagonals; Rectangle: opposite sides & diagonals equal"],
      ["Equidistant Point", "Set PA² = PB² (square both sides first to avoid square roots)"],
      ["Trisection Points", "Divide segment in ratios 1:2 and 2:1"],
    ],
  },
  {
    topic: "Progressions",
    facts: [
      ["Arithmetic Progression (AP)", "Sequence where difference between consecutive terms is constant: d = aₙ − aₙ₋₁"],
      ["General (nth) Term Formula", "aₙ = a + (n − 1)d"],
      ["nth Term from the End", "aₙ(from end) = l − (n − 1)d where l is the last term"],
      ["Sum of First n Terms", "Sₙ = (n/2)[2a + (n − 1)d] = (n/2)(a + l)"],
      ["Finding aₙ from Sₙ", "aₙ = Sₙ − Sₙ₋₁ (for n ≥ 2), and a₁ = S₁"],
      ["Sum of First n Natural Numbers", "1 + 2 + ... + n = n(n + 1) / 2"],
      ["Sum of First n Odd Numbers", "1 + 3 + 5 + ... + (2n − 1) = n²"],
      ["Sum of First n Even Numbers", "2 + 4 + 6 + ... + 2n = n(n + 1)"],
      ["Three Terms in AP Trick", "Assume (a − d), a, (a + d) when sum is given"],
      ["Four Terms in AP Trick", "Assume (a − 3d), (a − d), (a + d), (a + 3d) with common difference 2d"],
      ["Arithmetic Mean", "If a, b, c are in AP, then 2b = a + c ⇒ b = (a + c)/2"],
      ["Finite vs Infinite AP", "Finite AP has a definite last term; infinite AP continues endlessly"],
    ],
  },
  {
    topic: "PAIR OF LINEAR EQUATIONS IN TWO VARIABLES",
    facts: [
      ["Standard Form", "a₁x + b₁y + c₁ = 0 and a₂x + b₂y + c₂ = 0"],
      ["Intersecting Lines (Unique Solution)", "a₁/a₂ ≠ b₁/b₂ → Consistent & Independent"],
      ["Coincident Lines (Infinite Solutions)", "a₁/a₂ = b₁/b₂ = c₁/c₂ → Consistent & Dependent"],
      ["Parallel Lines (No Solution)", "a₁/a₂ = b₁/b₂ ≠ c₁/c₂ → Inconsistent"],
      ["Substitution Method", "Express one variable in terms of the other from Eq. 1 and substitute into Eq. 2"],
      ["Elimination Method", "Multiply equations to make coefficients of x or y equal, then add/subtract to eliminate one variable"],
      ["Graphical Method", "Plot both lines; their intersection coordinate (x, y) is the unique solution"],
      ["Two-Digit Number Trick", "Number = 10x + y; Reversed number = 10y + x"],
      ["Upstream & Downstream Boats", "Downstream speed = u + v; Upstream speed = u − v (u = boat in still water, v = stream)"],
      ["Age Problems Tip", "If present age is x, t years ago was (x − t) and t years hence will be (x + t)"],
      ["Fraction Problems Tip", "Assume fraction as x/y and form two equations from numerator/denominator conditions"],
      ["Fixed + Variable Charge", "Total Charge = Fixed charge (x) + (Rate per unit × units) (y)"],
    ],
  },
  {
    topic: "INTRODUCTION TO TRIGONOMETRY",
    facts: [
      ["Primary Ratios (SOH-CAH-TOA)", "sin θ = P/H, cos θ = B/H, tan θ = P/B"],
      ["Reciprocal Ratios", "cosec θ = 1/sin θ = H/P, sec θ = 1/cos θ = H/B, cot θ = 1/tan θ = B/P"],
      ["Quotient Relations", "tan θ = sin θ / cos θ; cot θ = cos θ / sin θ"],
      ["Values at 0°", "sin 0° = 0, cos 0° = 1, tan 0° = 0"],
      ["Values at 30°", "sin 30° = 1/2, cos 30° = √3/2, tan 30° = 1/√3"],
      ["Values at 45°", "sin 45° = 1/√2, cos 45° = 1/√2, tan 45° = 1"],
      ["Values at 60°", "sin 60° = √3/2, cos 60° = 1/2, tan 60° = √3"],
      ["Values at 90°", "sin 90° = 1, cos 90° = 0, tan 90° = Not Defined"],
      ["Complementary Angles", "sin(90° − θ) = cos θ; tan(90° − θ) = cot θ; sec(90° − θ) = cosec θ"],
      ["Bounds of sin & cos", "For acute θ, 0 ≤ sin θ ≤ 1 and 0 ≤ cos θ ≤ 1 (never > 1)"],
      ["Pythagorean Triples", "(3,4,5), (5,12,13), (8,15,17), (7,24,25) speed up right-triangle ratio problems"],
      ["Important Caution", "sin(A + B) ≠ sin A + sin B; sin θ is NOT sin × θ"],
    ],
  },
  {
    topic: "REAL NUMBERS",
    facts: [
      ["Euclid's Division Lemma", "For positive integers a, b there exist unique q, r such that a = bq + r, 0 ≤ r < b"],
      ["Fundamental Theorem of Arithmetic", "Every composite number can be uniquely factorised as a product of primes (ignoring order)"],
      ["HCF via Prime Factorisation", "Product of the SMALLEST power of each COMMON prime factor"],
      ["LCM via Prime Factorisation", "Product of the GREATEST power of each prime factor involved"],
      ["Two-Number Relation", "HCF(a, b) × LCM(a, b) = a × b (holds for 2 numbers ONLY, not 3!)"],
      ["Irrationality Proof (√p)", "Use proof by contradiction assuming √p = a/b (coprime) and showing p divides both a and b"],
      ["Prime Divisibility Theorem", "If prime p divides a², then p must divide a"],
      ["Terminating Decimal Condition", "Rational p/q (in lowest form) terminates iff q = 2ⁿ × 5ᵐ (n, m ≥ 0)"],
      ["Non-Terminating Repeating", "If denominator q has any prime factor other than 2 or 5 (e.g., 3, 7, 11)"],
      ["Decimal Places Count", "Number of decimal places before termination = max(n, m) where q = 2ⁿ × 5ᵐ"],
      ["Ending with Digit Zero", "6ⁿ or 4ⁿ can NEVER end with digit 0 because their prime factorisation lacks 5 (needs both 2 and 5)"],
      ["Rational + Irrational", "Sum, difference, non-zero product, or quotient of a rational and irrational is ALWAYS irrational"],
    ],
  },
  {
    topic: "QUADRATIC EQUATIONS",
    facts: [
      ["Standard Form", "ax² + bx + c = 0 where a, b, c ∈ ℝ and a ≠ 0"],
      ["Quadratic Formula (Sridharacharya)", "x = [−b ± √(b² − 4ac)] / (2a)"],
      ["Discriminant (D)", "D = b² − 4ac determines the nature of roots"],
      ["Two Distinct Real Roots", "When D > 0 (b² − 4ac > 0)"],
      ["Two Equal Real Roots", "When D = 0 ⇒ x = −b / (2a)"],
      ["No Real Roots", "When D < 0 (b² − 4ac < 0)"],
      ["Factorisation (Middle Term Split)", "Find two numbers whose sum = b and product = a × c"],
      ["Sum & Product of Roots", "α + β = −b/a and αβ = c/a"],
      ["Forming Equation from Roots", "x² − (α + β)x + αβ = 0"],
      ["Consecutive Integers Word Problems", "Take x, (x + 1); for consecutive even/odd take x, (x + 2)"],
      ["Speed-Time Word Problems", "Time difference: (Distance / Original Speed) − (Distance / Increased Speed) = Δt"],
      ["Pipe/Work Problems", "If pipe fills tank in x hours, work done in 1 hour = 1/x"],
    ],
  },
  {
    topic: "PROBABILITY",
    facts: [
      ["Theoretical Probability", "P(E) = Number of favourable outcomes ÷ Total number of equally likely outcomes"],
      ["Range of Probability", "0 ≤ P(E) ≤ 1 (never negative, never greater than 1)"],
      ["Sure & Impossible Events", "P(Sure event) = 1; P(Impossible event) = 0"],
      ["Complementary Event", "P(E) + P(not E) = 1 ⇒ P(Ē) = 1 − P(E)"],
      ["Sum of Elementary Events", "Sum of probabilities of all elementary events of an experiment is always 1"],
      ["Coins Sample Space", "1 coin: 2 outcomes; 2 coins: 4 (HH, HT, TH, TT); 3 coins: 8 outcomes"],
      ["Dice Sample Space", "1 die: 6 outcomes; 2 dice: 36 outcomes (doublets = 6/36 = 1/6)"],
      ["52-Card Deck Breakdown", "26 Red (13 Hearts, 13 Diamonds) + 26 Black (13 Spades, 13 Clubs)"],
      ["Face Cards & Aces", "12 Face cards (4 Kings, 4 Queens, 4 Jacks); 4 Aces (Aces are NOT face cards!)"],
      ["Leap Year Problem", "366 days = 52 weeks + 2 extra days ⇒ P(53 Sundays) = 2/7; Non-leap year = 1/7"],
      ["At Least / At Most Tip", "P(at least one) = 1 − P(none)"],
      ["Geometric Probability", "P(E) = Favourable Area ÷ Total Area"],
    ],
  },
  {
    topic: "POLYNOMIALS",
    facts: [
      ["Degree of Polynomial", "Highest power of variable x with non-zero coefficient (Linear=1, Quadratic=2, Cubic=3)"],
      ["Zero of a Polynomial", "Value k such that p(k) = 0"],
      ["Geometrical Meaning of Zeroes", "x-coordinates of points where graph y = p(x) intersects the x-axis"],
      ["Max Number of Zeroes", "A polynomial of degree n has AT MOST n real zeroes"],
      ["Parabola Orientation", "For ax² + bx + c: opens UPWARD if a > 0, opens DOWNWARD if a < 0"],
      ["Quadratic Zeroes Relation", "α + β = −b/a and αβ = c/a"],
      ["Forming Quadratic Polynomial", "p(x) = k[x² − (α + β)x + αβ]"],
      ["Cubic Zeroes Relation", "α+β+γ = −b/a, αβ+βγ+γα = c/a, αβγ = −d/a"],
      ["Useful Symmetric Identities", "α² + β² = (α + β)² − 2αβ; 1/α + 1/β = (α + β)/(αβ)"],
      ["Reciprocal Zeroes Condition", "If one zero is reciprocal of the other, then αβ = 1 ⇒ c = a"],
      ["Equal & Opposite Zeroes", "If zeroes are α and −α, then α + (−α) = 0 ⇒ b = 0"],
      ["Division Algorithm", "p(x) = g(x)·q(x) + r(x), where r(x) = 0 or deg r(x) < deg g(x)"],
    ],
  },
  {
    topic: "SURFACE AREAS AND VOLUMES",
    facts: [
      ["Cube (edge a)", "LSA = 4a², TSA = 6a², Volume = a³, Diagonal = a√3"],
      ["Cuboid (l, b, h)", "LSA = 2h(l + b), TSA = 2(lb + bh + hl), Volume = lbh"],
      ["Cylinder (r, h)", "CSA = 2πrh, TSA = 2πr(r + h), Volume = πr²h"],
      ["Cone (r, h, l)", "l = √(r² + h²), CSA = πrl, TSA = πr(r + l), Volume = (1/3)πr²h"],
      ["Sphere (r)", "Surface Area = 4πr², Volume = (4/3)πr³"],
      ["Hemisphere (r)", "CSA = 2πr², TSA = 3πr², Volume = (2/3)πr³"],
      ["Combination of Solids (Surface Area)", "Add ONLY the visible exposed curved/flat surfaces — NEVER add hidden joined bases!"],
      ["Combination of Solids (Volume)", "Total Volume = Sum of individual volumes (or difference if hollowed out)"],
      ["Melting & Recasting Rule", "Volume stays CONSERVED when a solid is melted and reshaped into another solid"],
      ["Hollow Cylinder (R, r, h)", "Volume = π(R² − r²)h"],
      ["Capsule / Toy Shapes", "Cylinder + 2 hemispheres (CSA = 2πrh + 4πr²); Cone + hemisphere (CSA = πrl + 2πr²)"],
      ["Unit Conversions", "1 m³ = 1000 litres; 1 litre = 1000 cm³"],
    ],
  },
  {
    topic: "HEIGHTS AND DISTANCES: Angle of elevation, Angle of Depression",
    facts: [
      ["Line of Sight", "Straight line drawn from the observer's eye to the point being viewed on the object"],
      ["Angle of Elevation", "Angle above the horizontal when looking UP at an object"],
      ["Angle of Depression", "Angle below the horizontal when looking DOWN at an object"],
      ["Alternate Interior Angles Rule", "Angle of depression from top = Angle of elevation from bottom (horizontal lines are parallel)"],
      ["45° Shortcut", "In a 45° right triangle, Height = Base (tan 45° = 1)"],
      ["60° Shortcut", "tan 60° = √3 ⇒ Height = Base × √3"],
      ["30° Shortcut", "tan 30° = 1/√3 ⇒ Base = Height × √3"],
      ["Standard Values to Memorise", "√2 ≈ 1.414, √3 ≈ 1.732"],
      ["Two-Angle Tower Problems", "Use two right triangles sharing the vertical height h; express both bases in terms of h and subtract/add"],
      ["Broken Tree Problem", "Total tree height = Standing vertical part (h) + Broken slant hypotenuse (l)"],
      ["Moving Car / Ship Speed", "Distance moved between angles = d₁ − d₂; Speed = Distance ÷ Time"],
      ["Always Draw Diagram First", "Label right angles, horizontal eye level, and given observer height (e.g., 1.5 m boy) before solving"],
    ],
  },
  {
    topic: "STATISTICS",
    facts: [
      ["Class Mark (xᵢ)", "xᵢ = (Upper Class Limit + Lower Class Limit) ÷ 2"],
      ["Direct Mean Formula", "x̄ = Σfᵢxᵢ / Σfᵢ"],
      ["Assumed Mean Method", "x̄ = a + (Σfᵢdᵢ / Σfᵢ) where dᵢ = xᵢ − a"],
      ["Step-Deviation Method", "x̄ = a + h × (Σfᵢuᵢ / Σfᵢ) where uᵢ = (xᵢ − a)/h"],
      ["Modal Class & Mode Formula", "Mode = l + [(f₁ − f₀) / (2f₁ − f₀ − f₂)] × h (f₁ = max frequency)"],
      ["Median Class & Median Formula", "Median = l + [(n/2 − cf) / f] × h (cf = cumulative freq of PRECEDING class)"],
      ["Empirical Relationship", "3 Median = Mode + 2 Mean"],
      ["Inclusive to Exclusive Classes", "Subtract 0.5 from lower limit and add 0.5 to upper limit to make class intervals continuous"],
      ["Cumulative Frequency (cf)", "Running total of frequencies; last cf always equals total observations n = Σfᵢ"],
      ["Missing Frequency Problems", "Use Σfᵢ = n as Eq. 1 and the Mean/Median formula as Eq. 2"],
      ["Ogive Intersection", "x-coordinate of intersection of 'Less than' and 'More than' ogives gives the Median"],
      ["Central Tendency Choice", "Mean uses all values; Median resists extreme outliers; Mode finds most frequent category"],
    ],
  },
  {
    topic: "AREAS RELATED TO CIRCLES",
    facts: [
      ["Circumference & Area", "C = 2πr = πd; Area = πr² (π ≈ 22/7 or 3.14)"],
      ["Area of Sector", "Area = (θ / 360°) × πr² = ½ × l × r"],
      ["Length of Arc (l)", "l = (θ / 360°) × 2πr"],
      ["Perimeter of Sector", "Perimeter = 2r + Arc length l"],
      ["Area of Minor Segment", "Area(Sector) − Area(△OAB) = (θ/360°)πr² − ½r² sin θ"],
      ["Area of Major Sector/Segment", "Total Circle Area (πr²) − Area of Minor Sector/Segment"],
      ["Area of Quadrant (θ = 90°)", "¼ πr²"],
      ["Area of Semicircle (θ = 180°)", "½ πr²; Perimeter = πr + 2r"],
      ["Concentric Ring Area", "π(R² − r²) = π(R − r)(R + r)"],
      ["Clock Hand Angles", "Minute hand = 6° per minute (360°/60); Hour hand = 0.5° per minute (30°/hour)"],
      ["Wheel Revolutions", "Number of revolutions = Total distance ÷ Circumference (2πr)"],
      ["Triangle in 60°/90°/120° Sector", "60° → equilateral (√3/4)r²; 90° → right (½)r²; 120° → (√3/4)r²"],
    ],
  },
  {
    topic: "TRIGONOMETRIC IDENTITIES",
    facts: [
      ["Fundamental Identity 1", "sin²θ + cos²θ = 1 ⇒ sin²θ = 1 − cos²θ and cos²θ = 1 − sin²θ"],
      ["Fundamental Identity 2", "1 + tan²θ = sec²θ ⇒ sec²θ − tan²θ = 1"],
      ["Fundamental Identity 3", "1 + cot²θ = cosec²θ ⇒ cosec²θ − cot²θ = 1"],
      ["Difference of Squares Tricks", "(sec θ + tan θ)(sec θ − tan θ) = 1 ⇒ sec θ − tan θ = 1/(sec θ + tan θ)"],
      ["Cosec-Cot Reciprocal Trick", "(cosec θ + cot θ)(cosec θ − cot θ) = 1 ⇒ cosec θ − cot θ = 1/(cosec θ + cot θ)"],
      ["Golden Proof Strategy", "Convert all tan, cot, sec, cosec into sin θ and cos θ, take LCM, and simplify"],
      ["Rationalising Trick", "For √[(1 + sin θ)/(1 − sin θ)], multiply numerator & denominator by (1 + sin θ)"],
      ["Algebraic Identities Used", "a²−b² = (a−b)(a+b); a³−b³ = (a−b)(a²+ab+b²); (a+b)² = a²+2ab+b²"],
      ["sin⁴θ − cos⁴θ", "Factor as (sin²θ − cos²θ)(sin²θ + cos²θ) = sin²θ − cos²θ"],
      ["tan θ + cot θ", "= (sin²θ + cos²θ)/(sin θ cos θ) = sec θ · cosec θ"],
      ["sin⁶θ + cos⁶θ", "= (sin²θ + cos²θ)³ − 3sin²θ cos²θ(1) = 1 − 3sin²θ cos²θ"],
      ["LHS = RHS Verification", "Always start from the more complex side (or simplify both sides independently to the same expression)"],
    ],
  },
  {
    topic: "CIRCLES",
    facts: [
      ["Tangent vs Secant", "Tangent touches circle at EXACTLY ONE point (point of contact); Secant intersects at TWO points"],
      ["Theorem 10.1 (Radius ⊥ Tangent)", "Tangent at any point of a circle is perpendicular to the radius through the point of contact (∠OPT = 90°)"],
      ["Theorem 10.2 (Equal Tangents)", "Lengths of two tangents drawn from an external point P to a circle are EQUAL (PA = PB)"],
      ["Number of Tangents", "Point inside circle: 0; Point on circle: 1; Point outside circle: 2"],
      ["Parallel Tangents", "A circle can have at most TWO parallel tangents (at opposite ends of a diameter)"],
      ["Supplementary Angle Property", "Angle between two tangents (∠APB) + angle subtended at centre (∠AOB) = 180°"],
      ["Line Joining Centre & External Point", "OP bisects both ∠APB and ∠AOB, and is perpendicular bisector of chord AB"],
      ["Tangent Length Formula", "PT = √(OP² − r²) using Pythagoras Theorem in right △OTP"],
      ["Quadrilateral Circumscribing a Circle", "Sum of opposite sides are equal: AB + CD = BC + DA"],
      ["Parallelogram Circumscribing a Circle", "Must be a RHOMBUS (since AB = CD, BC = DA and AB + CD = BC + DA ⇒ all 4 sides equal)"],
      ["Concentric Circles Chord", "Chord of larger circle touching smaller circle is bisected at point of contact; length = 2√(R² − r²)"],
      ["Cyclic Quadrilateral", "Opposite angles of a cyclic quadrilateral sum to 180°"],
    ],
  },
];

const SUBJECT_BUNDLES = [
  { subject: "Mathematics", code: "MATH", chapters: MATH_CHAPTERS },
  { subject: "Science", code: "SCI", chapters: SCIENCE_CHAPTERS },
  { subject: "Social Science", code: "SST", chapters: SOCIAL_SCIENCE_CHAPTERS },
  { subject: "English", code: "ENG", chapters: ENGLISH_CHAPTERS },
  { subject: "Computer Applications", code: "CMP", chapters: COMPUTER_CHAPTERS },
  { subject: "Home Science", code: "HSC", chapters: HOME_SCIENCE_CHAPTERS },
];

const BRANCH_COLORS = ["#4C3FBE", "#059669", "#D97706", "#2563EB", "#DB2777"];

const BRANCH_TITLES_BY_SUBJECT = {
  Mathematics: ["Core Definitions & Concepts", "Key Formulas & Theorems", "Problem-Solving Rules", "Exam Shortcuts & Edge Cases"],
  Science: ["Core Concepts & Definitions", "Laws, Reactions & Mechanisms", "Key Processes & Examples", "Board Exam Highlights"],
  "Social Science": ["Key Concepts & Background", "Major Events, Policies & Features", "Impacts & Case Studies", "Exam-Focused Takeaways"],
  English: ["Context, Author & Characters", "Key Plot / Theme Milestones", "Literary Devices & Highlights", "Exam & Interpretation Notes"],
  "Computer Applications": ["Core Fundamentals", "Syntax, Tags & Protocols", "Practical Usage & Rules", "Best Practices & Security"],
  "Home Science": ["Core Principles & Definitions", "Methods, Steps & Standards", "Practical Family Applications", "Exam Quick Revision"],
};

function buildTreeData(subject, topic, facts) {
  const branchLabels = BRANCH_TITLES_BY_SUBJECT[subject] || [
    "Core Concepts",
    "Key Details",
    "Applications",
    "Exam Revision",
  ];
  const branchCount = Math.min(branchLabels.length, Math.max(2, Math.ceil(facts.length / 4)));
  const buckets = Array.from({ length: branchCount }, () => []);
  facts.forEach((f, idx) => {
    buckets[idx % branchCount].push(f);
  });

  const children = buckets.map((items, bIdx) => ({
    id: `b${bIdx + 1}`,
    title: branchLabels[bIdx] || `Section ${bIdx + 1}`,
    summary: `${items.length} key concepts to revise`,
    color: BRANCH_COLORS[bIdx % BRANCH_COLORS.length],
    children: items.map(([term, detail], cIdx) => ({
      id: `b${bIdx + 1}_n${cIdx + 1}`,
      title: term,
      summary: detail.length > 95 ? `${detail.slice(0, 92)}...` : detail,
      detail: detail.length > 95 ? detail : `NCERT Class 10 ${subject} (${topic}): ${detail}`,
    })),
  }));

  const nodeCount = 1 + children.reduce((acc, b) => acc + 1 + b.children.length, 0);

  return {
    nodeCount,
    tree: {
      id: "root",
      title: topic,
      subtitle: `Class 10 ${subject} • Interactive Mind Map`,
      color: "#4C3FBE",
      children,
    },
  };
}

async function seedMindmaps() {
  console.log("🚀 Starting Class 10 Interactive Mind Maps Seeder (99 chapters across all 6 subjects)...");

  // Verify mindmaps table exists
  const { error: tableCheckErr } = await supabase.from("mindmaps").select("id").limit(1);
  if (tableCheckErr) {
    console.error("❌ public.mindmaps table check failed:", tableCheckErr.message);
    console.error("Please run the CREATE TABLE public.mindmaps SQL in Supabase first.");
    process.exit(1);
  }

  // Fetch existing MM-C10-* SKUs for idempotency
  const { data: existingProducts, error: exErr } = await supabase
    .from("products")
    .select("sku")
    .eq("product_type", "mind_maps")
    .like("sku", "MM-C10-%");

  if (exErr) {
    console.error("Failed to fetch existing mind map products:", exErr.message);
    process.exit(1);
  }
  const existingSkus = new Set((existingProducts || []).map((r) => String(r.sku || "").trim()));
  console.log(`Found ${existingSkus.size} existing Class 10 mind map products.`);

  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const bundle of SUBJECT_BUNDLES) {
    let subCreated = 0;
    for (let i = 0; i < bundle.chapters.length; i++) {
      const ch = bundle.chapters[i];
      const chCode = String(i + 1).padStart(2, "0");
      const sku = `MM-C10-${bundle.code}-CH${chCode}`;
      if (existingSkus.has(sku)) {
        skipped++;
        continue;
      }

      const title = `${ch.topic} — Interactive Mind Map`;
      const { tree, nodeCount } = buildTreeData(bundle.subject, ch.topic, ch.facts);
      const now = new Date().toISOString();

      try {
        const { data: mmRow, error: mmErr } = await supabase
          .from("mindmaps")
          .insert({
            title,
            goal: "Class 10",
            subject: bundle.subject,
            topic: ch.topic,
            tree_data: tree,
            node_count: nodeCount,
            created_at: now,
            updated_at: now,
          })
          .select("id")
          .single();

        if (mmErr || !mmRow) throw new Error(mmErr?.message || "mindmaps insert failed");

        const mindmapRef = `mindmap:${mmRow.id}`;
        const { error: prodErr } = await supabase.from("products").insert({
          title,
          description: `Interactive arrow-expandable mind map for ${ch.topic} (Class 10 ${bundle.subject}) with ${nodeCount} structured concepts, formulas, and revision tracking. Unlocks in your Notes library.`,
          price: 0,
          mrp: 49,
          product_type: "mind_maps",
          category: "Class 10",
          subject: bundle.subject,
          topic: ch.topic,
          thumbnail: "",
          images: [],
          is_digital: true,
          is_free: true,
          status: "active",
          featured: i === 0,
          test_series_ids: [],
          notes_pdf_url: mindmapRef,
          notes_title: title,
          notes_type: "Mind Maps",
          allow_preview: false,
          preview_pages: "",
          digital_file_url: mindmapRef,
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
          await supabase.from("mindmaps").delete().eq("id", mmRow.id);
          throw new Error(prodErr.message);
        }

        created++;
        subCreated++;
      } catch (err) {
        failed++;
        console.error(`❌ Failed ${sku}:`, err.message);
      }
    }
    console.log(`✅ ${bundle.subject} (${bundle.chapters.length} chapters): created ${subCreated} mind maps`);
  }

  console.log(`\n🎉 DONE! Created: ${created} interactive mind maps, Skipped: ${skipped}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

seedMindmaps().catch((err) => {
  console.error("Fatal mindmap seeder error:", err);
  process.exit(1);
});
