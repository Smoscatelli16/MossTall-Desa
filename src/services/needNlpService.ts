// src/services/needNlpService.ts
import axios from 'axios';
import { NeedSentimentLabel } from '@prisma/client';
import prisma from '../lib/prisma';
import { getPostHogClient } from '../lib/posthog';
import { resolveAnalyticalZone } from '../utils/territorialZone';

export interface NeedNlpClassification {
  sentimentLabel: NeedSentimentLabel;
  urgencyScore: number; // 0 - 100
  detectedTopics: string[];
}

const URGENCY_TERMS = [
  'urgente',
  'ya',
  'hoy mismo',
  'en el dia',
  'ahora',
  'inmediato',
  'emergencia',
  'cuanto antes',
  'rapido',
  'sin luz',
  'sin agua',
  'se rompio',
  'no arranca',
  'auxilio',
  'desesperado',
];

const FRUSTRATION_TERMS = [
  'no consigo',
  'nadie tiene',
  'harto',
  'cansado',
  'imposible conseguir',
  'carisimo',
  'estafa',
  'mal servicio',
  'no anda',
  'falla',
  'problema grave',
  'corte',
  'desabastecimiento',
  'falta',
];

const OPPORTUNITY_TERMS = [
  'compro por mayor',
  'presupuesto',
  'busco proveedor',
  'lote',
  'cantidad',
  'inversión',
  'inversion',
  'proyecto',
  'abierto a ofertas',
  'pago contado',
  'efectivo',
  'transferencia inmediata',
];

const TOPIC_LEXICON: Record<string, string[]> = {
  ENERGIA: ['grupo electrogeno', 'generador', 'bateria', 'inversor', 'linterna', 'corte de luz', 'luz'],
  AGUA: ['tanque', 'bomba', 'agua', 'plomero', 'cano', 'cisterna', 'filtro'],
  PLAGAS_SALUD: ['repelente', 'dengue', 'mosquito', 'fumigacion', 'farmacia', 'remedio'],
  SEGURIDAD: ['cerradura', 'cerrajero', 'camara', 'alarma', 'reja', 'candado'],
  MOVILIDAD_AUTOMOTOR: ['repuesto', 'cubierta', 'neumatico', 'mecanico', 'moto', 'auto', 'bateria'],
  CONSTRUCCION_HOGAR: ['albanil', 'electricista', 'techo', 'chapa', 'cemento', 'pintor', 'aire acondicionado'],
  TECNOLOGIA: ['notebook', 'celular', 'pantalla', 'tecnico', 'pc', 'internet', 'router'],
};

const normalizeText = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

// Clasificador determinista local (OPEX $0, ejecución < 2ms)
export const classifyNeedLocally = (title: string, description: string): NeedNlpClassification => {
  const combined = normalizeText(`${title} ${description}`);
  const exclamations = (title + description).split('!').length - 1;
  const upperChars = (title + description).replace(/[^A-ZÁÉÍÓÚÑ]/g, '').length;
  const totalLetters = (title + description).replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '').length;
  const capsRatio = totalLetters > 8 ? upperChars / totalLetters : 0;

  let urgencyHits = 0;
  for (const term of URGENCY_TERMS) {
    if (combined.includes(term)) urgencyHits += 1;
  }

  let frustrationHits = 0;
  for (const term of FRUSTRATION_TERMS) {
    if (combined.includes(term)) frustrationHits += 1;
  }

  let opportunityHits = 0;
  for (const term of OPPORTUNITY_TERMS) {
    if (combined.includes(term)) opportunityHits += 1;
  }

  const detectedTopics: string[] = [];
  for (const [topic, terms] of Object.entries(TOPIC_LEXICON)) {
    if (terms.some((term) => combined.includes(term))) {
      detectedTopics.push(topic);
    }
  }

  let urgencyScore = 20 + urgencyHits * 22 + frustrationHits * 10 + Math.min(exclamations * 5, 15);
  if (capsRatio > 0.55) urgencyScore += 12;
  if (
    detectedTopics.includes('ENERGIA') ||
    detectedTopics.includes('AGUA') ||
    detectedTopics.includes('PLAGAS_SALUD')
  ) {
    urgencyScore += 12;
  }
  urgencyScore = Math.max(5, Math.min(100, urgencyScore));

  let sentimentLabel: NeedSentimentLabel = NeedSentimentLabel.NEUTRAL;
  if (urgencyHits >= 1 && urgencyScore >= 55) {
    sentimentLabel = NeedSentimentLabel.URGENT;
  } else if (frustrationHits >= 1) {
    sentimentLabel = NeedSentimentLabel.FRUSTRATED;
  } else if (opportunityHits >= 1) {
    sentimentLabel = NeedSentimentLabel.OPPORTUNITY;
  }

  return {
    sentimentLabel,
    urgencyScore,
    detectedTopics: detectedTopics.length > 0 ? detectedTopics : ['GENERAL'],
  };
};

// Soporte opcional para modelo externo vía env con fallback local garantizado
const classifyNeedWithOptionalRemote = async (
  title: string,
  description: string
): Promise<NeedNlpClassification> => {
  const endpoint = process.env.NLP_CLASSIFIER_URL;
  if (!endpoint) {
    return classifyNeedLocally(title, description);
  }

  try {
    const response = await axios.post(
      endpoint,
      { title, description },
      {
        timeout: 3500,
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.NLP_CLASSIFIER_API_KEY
            ? { Authorization: `Bearer ${process.env.NLP_CLASSIFIER_API_KEY}` }
            : {}),
        },
      }
    );

    const data = response.data || {};
    const validLabels = Object.values(NeedSentimentLabel);
    if (validLabels.includes(data.sentimentLabel) && typeof data.urgencyScore === 'number') {
      return {
        sentimentLabel: data.sentimentLabel,
        urgencyScore: Math.max(0, Math.min(100, Math.round(data.urgencyScore))),
        detectedTopics: Array.isArray(data.detectedTopics)
          ? data.detectedTopics.map(String).slice(0, 10)
          : ['GENERAL'],
      };
    }
  } catch {
    // Fallback silencioso al motor local
  }

  return classifyNeedLocally(title, description);
};

// Disparo Fire-and-Forget (Zero-Impact en latencia HTTP de createNeed)
export const triggerNeedNlpAnalysis = (params: {
  needId: string;
  userId: string;
  title: string;
  description: string;
  categoryId?: string | null;
}): void => {
  setImmediate(() => {
    void (async () => {
      try {
        const classification = await classifyNeedWithOptionalRemote(
          params.title,
          params.description
        );

        await prisma.needListing.update({
          where: { id: params.needId },
          data: {
            sentimentLabel: classification.sentimentLabel,
            urgencyScore: classification.urgencyScore,
            detectedTopics: classification.detectedTopics,
            nlpAnalyzedAt: new Date(),
          },
        });

        const userAddress = await prisma.address.findFirst({
          where: { userId: params.userId },
          select: {
            city: true,
            reference: true,
            zipCode: true,
            street: true,
            latitude: true,
            longitude: true,
          },
          orderBy: { createdAt: 'desc' },
        });

        const geo = resolveAnalyticalZone(userAddress);

        const posthog = getPostHogClient();
        if (posthog) {
          posthog.capture({
            distinctId: 'system_need_nlp_service',
            event: 'reverse_market_nlp_classified',
            properties: {
              sentiment_label: classification.sentimentLabel,
              urgency_score: classification.urgencyScore,
              detected_topics: classification.detectedTopics,
              zone: geo.zone,
              municipality: geo.municipality,
              is_micro_zone: geo.isMicroZone,
              category_id: params.categoryId || null,
            },
          });
          await posthog.flush();
        }
      } catch (error) {
        console.error('⚠️ [NeedNlpService]: Error silencioso en clasificación NLP:', error);
      }
    })();
  });
};