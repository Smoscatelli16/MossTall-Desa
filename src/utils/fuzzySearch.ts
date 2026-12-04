// src/utils/fuzzySearch.ts

export const normalizeSearchText = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const phoneticNormalize = (token: string): string =>
  normalizeSearchText(token)
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/y/g, 'i')
    .replace(/ll/g, 'i')
    .replace(/w/g, 'u')
    .replace(/k/g, 'c')
    .replace(/h/g, '')
    .replace(/(.)\1+/g, '$1');

const buildTrigrams = (value: string): Set<string> => {
  const padded = `  ${value} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
};

export const trigramSimilarity = (a: string, b: string): number => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = buildTrigrams(a);
  const setB = buildTrigrams(b);
  let intersection = 0;
  for (const tri of setA) {
    if (setB.has(tri)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
};

export const boundedLevenshtein = (a: string, b: string, maxDist = 2): number => {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;

  const dp = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;

  for (let i = 1; i <= a.length; i++) {
    let prevDiag = dp[0];
    dp[0] = i;
    let rowMin = dp[0];

    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prevDiag + cost);
      prevDiag = temp;
      if (dp[j] < rowMin) rowMin = dp[j];
    }

    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[b.length];
};

export const scoreFuzzyTermAgainstWords = (term: string, candidateWords: string[]): number => {
  const normTerm = normalizeSearchText(term);
  if (!normTerm) return 0;
  const phonTerm = phoneticNormalize(normTerm);

  let best = 0;
  for (const rawWord of candidateWords) {
    if (!rawWord) continue;
    if (rawWord === normTerm) return 1;
    if (rawWord.includes(normTerm) || (normTerm.length >= 4 && normTerm.includes(rawWord))) {
      best = Math.max(best, 0.92);
      continue;
    }

    const phonWord = phoneticNormalize(rawWord);
    if (phonTerm.length >= 3 && phonWord === phonTerm) {
      best = Math.max(best, 0.94);
      continue;
    }
    if (phonTerm.length >= 4 && phonWord.includes(phonTerm)) {
      best = Math.max(best, 0.85);
      continue;
    }

    const maxAllowedDist = normTerm.length >= 6 ? 2 : 1;
    const rawDist = boundedLevenshtein(normTerm, rawWord, maxAllowedDist);
    if (rawDist <= maxAllowedDist) {
      best = Math.max(best, rawDist === 1 ? 0.82 : 0.72);
    } else if (phonTerm.length >= 3) {
      const phonDist = boundedLevenshtein(phonTerm, phonWord, maxAllowedDist);
      if (phonDist <= maxAllowedDist) {
        best = Math.max(best, phonDist === 1 ? 0.8 : 0.7);
      }
    }

    if (normTerm.length >= 4) {
      const triRaw = trigramSimilarity(normTerm, rawWord);
      const triPhon = trigramSimilarity(phonTerm, phonWord);
      const triScore = Math.max(triRaw, triPhon);
      if (triScore >= 0.42) {
        best = Math.max(best, triScore);
      }
    }
  }

  return best;
};