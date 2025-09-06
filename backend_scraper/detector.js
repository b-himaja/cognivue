// detector.js
import natural from 'natural';

// Expanded phrase lists (examples) - you should expand these for your domain
const urgencyPatterns = [
  'act now', 'limited time', 'last chance', 'hurry', "don't miss", 'ends today', 'today only', 'limited offer', 'offer expires', 'expires soon', 'now only', 'sale ends'
];
const scarcityPatterns = [
  'only \\d+ left', 'only \\d+ spots', 'while supplies last', 'limited stock', 'selling fast', 'low inventory', 'almost gone'
];
const confirmShamePatterns = [
  "no thanks,? i don't want", "i don't want to save", "i prefer to pay full price", "keep me out", 'no thanks.*save', "i don't want.*(save|discount|offer)",
  "not interested", "i'm not interested"
];
const defaultOptinPatterns = [
  'sign me up', 'opt me in', 'receive updates', 'subscribe me', 'add me to the mailing list', 'send me emails', 'subscribe for updates', 'join our list'
];

// Utility: fuzzy / semantic-like matching with TF-IDF + cosine similarity
function cosineSimilarity(vecA, vecB) {
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += (vecA[i] || 0) * (vecB[i] || 0);
    magA += (vecA[i] || 0) * (vecA[i] || 0);
    magB += (vecB[i] || 0) * (vecB[i] || 0);
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

// Create TF-IDF from candidate patterns
const tfidf = new natural.TfIdf();
const patternDocs = [...urgencyPatterns, ...scarcityPatterns, ...confirmShamePatterns, ...defaultOptinPatterns];
patternDocs.forEach((p) => tfidf.addDocument(p));

// For a given text, compute similarity to each pattern doc
function semanticMatches(text, threshold=0.35) {
  const matches = [];
  if (!text) return matches;
  const tokens = new natural.WordTokenizer().tokenize(text.toLowerCase());
  const docVec = [];
  // compute tf-idf vector for input text across patternDocs terms
  for (let i = 0; i < patternDocs.length; i++) {
    const pattern = patternDocs[i];
    const patternTokens = new natural.WordTokenizer().tokenize(pattern.toLowerCase());
    // score = sum of tfidf for pattern tokens in text
    let score = 0;
    patternTokens.forEach(t => {
      score += tfidf.tfidf(t, i);
    });
    docVec.push(score);
  }
  // compute similarity between docVec and each pattern doc vector
  for (let i = 0; i < patternDocs.length; i++) {
    const patVec = [];
    // build pattern vector: tfidf of pattern tokens in pattern doc (document i)
    const patternTokens = new natural.WordTokenizer().tokenize(patternDocs[i].toLowerCase());
    for (let j = 0; j < patternDocs.length; j++) {
      let s = 0;
      patternTokens.forEach(t => {
        s += tfidf.tfidf(t, j);
      });
      patVec.push(s);
    }
    const sim = cosineSimilarity(docVec, patVec);
    if (sim >= threshold) {
      matches.push({ pattern: patternDocs[i], score: sim });
    }
  }
  return matches;
}

function findRegexMatches(text, patterns) {
  const found = [];
  for (const p of patterns) {
    try {
      const re = new RegExp(p, 'i');
      const m = text.match(re);
      if (m) found.push({ pattern: p, match: m[0] });
    } catch(e) {}
  }
  return found;
}

// context-aware analysis - check if matches occur inside CTAs, banners, small-print, buttons
export async function analyzeWithContext({ url, dom, text, defaultChecked, contexts }) {
  const lowerText = (text || '') + ' ' + (dom || '');
  const analysis = {
    url,
    counts: {},
    matches: { urgency: [], scarcity: [], confirmShaming: [], defaultOptIns: [], defaultChecked: defaultChecked || [], contexts: contexts || [] },
    riskScore: 0
  };

  // regex matches
  analysis.matches.urgency = findRegexMatches(lowerText, urgencyPatterns);
  analysis.matches.scarcity = findRegexMatches(lowerText, scarcityPatterns);
  analysis.matches.confirmShaming = findRegexMatches(lowerText, confirmShamePatterns);
  analysis.matches.defaultOptIns = findRegexMatches(lowerText, defaultOptinPatterns);

  // semantic-ish matches
  const sem = semanticMatches(lowerText, 0.28); // lower threshold to catch paraphrases
  // classify semantic matches into buckets by comparing to known lists
  sem.forEach(s => {
    const p = s.pattern.toLowerCase();
    if (urgencyPatterns.map(x=>x.toLowerCase()).includes(p)) analysis.matches.urgency.push({ pattern: p, semanticScore: s.score });
    else if (scarcityPatterns.map(x=>x.toLowerCase()).includes(p)) analysis.matches.scarcity.push({ pattern: p, semanticScore: s.score });
    else if (confirmShamePatterns.map(x=>x.toLowerCase()).includes(p)) analysis.matches.confirmShaming.push({ pattern: p, semanticScore: s.score });
    else if (defaultOptinPatterns.map(x=>x.toLowerCase()).includes(p)) analysis.matches.defaultOptIns.push({ pattern: p, semanticScore: s.score });
    else {
      // fallback - push to urgency by default
      analysis.matches.urgency.push({ pattern: p, semanticScore: s.score });
    }
  });

  // contexts passed from page gives element-level info for keywords
  analysis.matches.contexts = contexts || [];

  // score weighting
  let score = 0;
  score += (analysis.matches.urgency.length) * 3;
  score += (analysis.matches.scarcity.length) * 3;
  score += (analysis.matches.confirmShaming.length) * 5;
  score += (analysis.matches.defaultOptIns.length) * 2;
  score += (analysis.matches.defaultChecked.length) * 6;

  analysis.counts.totalMatches = analysis.matches.urgency.length + analysis.matches.scarcity.length + analysis.matches.confirmShaming.length + analysis.matches.defaultOptIns.length + (analysis.matches.defaultChecked ? analysis.matches.defaultChecked.length : 0);
  analysis.riskScore = score;

  return analysis;
}

export function analyzeContent({ url, dom, text, defaultChecked }) {
  // backward compatible simple API
  return analyzeWithContext({ url, dom, text, defaultChecked, contexts: [] });
}
