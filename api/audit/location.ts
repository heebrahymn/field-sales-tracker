// Vercel Serverless Function: Hybrid Google Maps + OpenAI Client Location Audit
// Strictly enforces authenticated Country Sales Head (market-scoped) or HQ Admin access.
// Evaluates company name, branch name, submitted street/city address, and GPS pin WITHOUT requiring premises photos.

export type AiLocationVerdict = 'genuine_match' | 'needs_manual_check' | 'flagged_mismatch';
export type LocationAuditSelectionMethod = 'random_5pct' | 'pin_approval_check' | 'manual_check';

export interface GeoCandidate {
  source: 'google_places' | 'google_geocode' | 'nominatim';
  name: string | null;
  formattedAddress: string;
  latitude: number;
  longitude: number;
  types?: string[];
  companyNameMatch?: boolean;
  distanceDiffM?: number;
}

export interface ReverseGeocodeResult {
  source: 'google_geocode' | 'nominatim';
  formattedAddress: string;
  countryCode?: string | null;
  countryName?: string | null;
  locality?: string | null;
}

export interface DeterministicAssessment {
  verdict: AiLocationVerdict;
  confidenceScore: number;
  summary: string;
  signals: {
    companyListedOnMap: boolean;
    addressAreaAligned: boolean;
    countryMatched: boolean;
    keyReason: string;
  };
}

const MARKET_COUNTRIES: Record<string, { code: string; name: string }> = {
  NG: { code: 'NG', name: 'Nigeria' },
  ZM: { code: 'ZM', name: 'Zambia' },
  MW: { code: 'MW', name: 'Malawi' },
};

const BUSINESS_STOPWORDS = new Set([
  'ltd',
  'limited',
  'co',
  'company',
  'inc',
  'corp',
  'plc',
  'llc',
  'enterprise',
  'enterprises',
  'trading',
  'services',
  'service',
  'solutions',
  'solution',
  'logistics',
  'motors',
  'transport',
  'group',
  'nigeria',
  'zambia',
  'malawi',
  'the',
  'and',
  'for',
  'branch',
  'depot',
  'hub',
  'head',
  'office',
  'main',
]);

export function calculateLocationDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

function tokenize(value?: string | null): string[] {
  if (!value) return [];
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !BUSINESS_STOPWORDS.has(t));
}

export function isCompanyNameMatch(submittedCompany: string, candidateName?: string | null): boolean {
  if (!candidateName) return false;
  const companyTokens = tokenize(submittedCompany);
  const candidateTokens = new Set(tokenize(candidateName));
  if (companyTokens.length === 0 || candidateTokens.size === 0) {
    return candidateName.toLowerCase().includes(submittedCompany.trim().toLowerCase());
  }
  return companyTokens.some((t) => candidateTokens.has(t));
}

function hasAddressOverlap(
  submittedStreet: string,
  submittedCity: string | null | undefined,
  submittedBranch: string,
  reverseOrResolvedAddress: string | null | undefined
): boolean {
  if (!reverseOrResolvedAddress) return false;
  const addrLower = reverseOrResolvedAddress.toLowerCase();
  const addressTokens = Array.from(
    new Set([
      ...tokenize(submittedStreet),
      ...tokenize(submittedCity),
      ...tokenize(submittedBranch),
    ])
  ).filter((t) => !['near', 'opposite', 'behind', 'along', 'road', 'street', 'area', 'plot'].includes(t));

  if (addressTokens.length === 0) return false;
  return addressTokens.some((t) => addrLower.includes(t));
}

export function checkReverseCountryMatch(
  marketCode: string,
  reverse: ReverseGeocodeResult | null
): boolean {
  if (!reverse) return true; // Cannot conclusively fail country if reverse geocode failed
  const market = MARKET_COUNTRIES[marketCode] || MARKET_COUNTRIES.NG;
  if (reverse.countryCode && reverse.countryCode.trim().length === 2) {
    return reverse.countryCode.trim().toUpperCase() === market.code;
  }
  if (reverse.countryName) {
    return reverse.countryName.toLowerCase().includes(market.name.toLowerCase());
  }
  if (reverse.formattedAddress) {
    const addrLower = reverse.formattedAddress.toLowerCase();
    if (addrLower.includes(market.name.toLowerCase())) return true;
    const otherCountries = Object.values(MARKET_COUNTRIES)
      .filter((m) => m.code !== market.code)
      .map((m) => m.name.toLowerCase());
    if (otherCountries.some((c) => addrLower.includes(c))) return false;
  }
  return true;
}

export function pickBestForwardCandidate(
  candidates: GeoCandidate[],
  submittedCompany: string,
  submittedLat: number,
  submittedLng: number
): GeoCandidate | null {
  if (!candidates || candidates.length === 0) return null;

  const enriched = candidates.map((c) => ({
    ...c,
    companyNameMatch: isCompanyNameMatch(submittedCompany, c.name),
    distanceDiffM: calculateLocationDistanceMeters(
      submittedLat,
      submittedLng,
      c.latitude,
      c.longitude
    ),
  }));

  // Prefer company-matched Places candidates closest to submitted GPS coordinates;
  // next prefer any verified map match strictly below 200m, then forward geocode / closest overall.
  enriched.sort((a, b) => {
    if (Boolean(a.companyNameMatch) !== Boolean(b.companyNameMatch)) {
      return a.companyNameMatch ? -1 : 1;
    }
    const aWithin200 = (a.distanceDiffM ?? Infinity) < 200;
    const bWithin200 = (b.distanceDiffM ?? Infinity) < 200;
    if (aWithin200 !== bWithin200) {
      return aWithin200 ? -1 : 1;
    }
    if (a.source === 'google_geocode' && b.source !== 'google_geocode' && !b.companyNameMatch) {
      return -1;
    }
    if (b.source === 'google_geocode' && a.source !== 'google_geocode' && !a.companyNameMatch) {
      return 1;
    }
    return (a.distanceDiffM ?? Infinity) - (b.distanceDiffM ?? Infinity);
  });

  return enriched[0];
}

export function assessLocationDeterministically(params: {
  marketCode: string;
  organisationName: string;
  branchName: string;
  streetAddress: string;
  city?: string | null;
  bestCandidate: GeoCandidate | null;
  reverseGeocode: ReverseGeocodeResult | null;
}): DeterministicAssessment {
  const {
    marketCode,
    organisationName,
    branchName,
    streetAddress,
    city,
    bestCandidate,
    reverseGeocode,
  } = params;

  const market = MARKET_COUNTRIES[marketCode] || MARKET_COUNTRIES.NG;
  const countryMatched = checkReverseCountryMatch(marketCode, reverseGeocode);
  const reverseAligned = hasAddressOverlap(
    streetAddress,
    city,
    branchName,
    reverseGeocode?.formattedAddress
  );
  const forwardAligned = hasAddressOverlap(
    streetAddress,
    city,
    branchName,
    bestCandidate?.formattedAddress
  );
  const addressAreaAligned = reverseAligned || forwardAligned;
  const companyListedOnMap = Boolean(bestCandidate?.companyNameMatch);

  if (!countryMatched) {
    return {
      verdict: 'flagged_mismatch',
      confidenceScore: 96,
      summary: `Wrong country detected: the submitted GPS pin falls in "${
        reverseGeocode?.formattedAddress || reverseGeocode?.countryName || 'another country'
      }" instead of ${market.name}. Ask the salesperson to verify this site before keeping it active.`,
      signals: {
        companyListedOnMap,
        addressAreaAligned: false,
        countryMatched: false,
        keyReason: 'wrong_country_coordinates',
      },
    };
  }

  if (bestCandidate && typeof bestCandidate.distanceDiffM === 'number') {
    const dist = Math.round(bestCandidate.distanceDiffM);
    if (bestCandidate.distanceDiffM < 200) {
      return {
        verdict: 'genuine_match',
        confidenceScore: companyListedOnMap ? 95 : 88,
        summary: companyListedOnMap
          ? `Confirmed match: "${bestCandidate.name}" appears on Google Maps at "${bestCandidate.formattedAddress}", just ${dist} m from the submitted GPS pin (within the 200 m threshold).`
          : `Confirmed match: Google Maps found "${bestCandidate.formattedAddress}" just ${dist} m from the submitted GPS pin (within the 200 m threshold).`,
        signals: {
          companyListedOnMap,
          addressAreaAligned: true,
          countryMatched: true,
          keyReason: companyListedOnMap ? 'exact_business_below_200m' : 'within_200m_geofence_match',
        },
      };
    }

    if (dist <= 1000) {
      return {
        verdict: 'needs_manual_check',
        confidenceScore: companyListedOnMap ? 72 : 62,
        summary: `Moderate distance gap (${dist} m — above the 200 m threshold) between the submitted GPS pin (${
          reverseGeocode?.formattedAddress || 'area found on map'
        }) and Google Maps ("${bestCandidate.formattedAddress}"). Check the landmark details or confirm whether the pin was dropped at the main gate.`,
        signals: {
          companyListedOnMap,
          addressAreaAligned,
          countryMatched: true,
          keyReason: 'offset_between_200m_and_1000m',
        },
      };
    }

    // Distance > 1000m
    if (companyListedOnMap || forwardAligned) {
      return {
        verdict: 'flagged_mismatch',
        confidenceScore: companyListedOnMap ? 90 : 80,
        summary: `Large distance difference: Google Maps places "${
          bestCandidate.name || bestCandidate.formattedAddress
        }" ${(dist / 1000).toFixed(
          2
        )} km away from the submitted GPS pin (${
          reverseGeocode?.formattedAddress || 'pinned area'
        }). Ask the salesperson for on-site photo proof.`,
        signals: {
          companyListedOnMap,
          addressAreaAligned,
          countryMatched: true,
          keyReason: 'distance_exceeds_1000m',
        },
      };
    }

    return {
      verdict: 'needs_manual_check',
      confidenceScore: 54,
      summary: `Google Maps could not find an exact listing for "${organisationName}" near "${streetAddress}" (the closest broad area match is ${(
        dist / 1000
      ).toFixed(2)} km away). The submitted pin sits near "${
        reverseGeocode?.formattedAddress || 'the pinned area'
      }" — please review manually or confirm with the salesperson.`,
      signals: {
        companyListedOnMap: false,
        addressAreaAligned,
        countryMatched: true,
        keyReason: 'broad_geocode_only_check_landmark',
      },
    };
  }

  // No forward candidate found at all
  if (reverseGeocode?.formattedAddress) {
    return {
      verdict: 'needs_manual_check',
      confidenceScore: reverseAligned ? 64 : 48,
      summary: reverseAligned
        ? `"${organisationName}" is not listed by name on Google Maps, but the submitted GPS pin sits on a matching street/area ("${reverseGeocode.formattedAddress}"). Please review manually.`
        : `Google Maps could not find "${organisationName}" at "${streetAddress}". The submitted GPS pin points to "${reverseGeocode.formattedAddress}". Ask the salesperson to clarify.`,
      signals: {
        companyListedOnMap: false,
        addressAreaAligned: reverseAligned,
        countryMatched: true,
        keyReason: reverseAligned ? 'unlisted_business_area_matches' : 'unlisted_business_inconclusive',
      },
    };
  }

  return {
    verdict: 'needs_manual_check',
    confidenceScore: 40,
    summary: `Google Maps could not match "${organisationName} — ${streetAddress}". Please review the submitted details manually.`,
    signals: {
      companyListedOnMap: false,
      addressAreaAligned: false,
      countryMatched: true,
      keyReason: 'no_map_match_available',
    },
  };
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function lookupWithGoogleMaps(params: {
  organisationName: string;
  branchName: string;
  streetAddress: string;
  city?: string | null;
  marketCode: string;
  submittedLat: number;
  submittedLng: number;
  apiKey: string;
}): Promise<{
  candidates: GeoCandidate[];
  reverse: ReverseGeocodeResult | null;
  errorNote?: string;
}> {
  const market = MARKET_COUNTRIES[params.marketCode] || MARKET_COUNTRIES.NG;
  const candidates: GeoCandidate[] = [];
  let reverse: ReverseGeocodeResult | null = null;
  const errors: string[] = [];

  const textQueryParts = [
    params.organisationName,
    params.streetAddress,
    params.city || '',
    market.name,
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  const geocodeAddressParts = [
    params.streetAddress,
    params.city || '',
    market.name,
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  const placesPromise = (async () => {
    try {
      const resp = await fetchWithTimeout('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': params.apiKey,
          // Keep strictly within Places Pro minimal fields (id, displayName, formattedAddress, location, types)
          'X-Goog-FieldMask':
            'places.id,places.displayName,places.formattedAddress,places.location,places.types',
        },
        body: JSON.stringify({
          textQuery: textQueryParts.join(', '),
          regionCode: market.code.toLowerCase(),
          maxResultCount: 3,
        }),
      });

      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        errors.push(`Places HTTP ${resp.status}: ${txt.slice(0, 140)}`);
        return;
      }

      const json: any = await resp.json();
      const places = Array.isArray(json?.places) ? json.places : [];
      for (const p of places) {
        if (typeof p?.location?.latitude === 'number' && typeof p?.location?.longitude === 'number') {
          candidates.push({
            source: 'google_places',
            name: p.displayName?.text || null,
            formattedAddress: p.formattedAddress || '',
            latitude: p.location.latitude,
            longitude: p.location.longitude,
            types: Array.isArray(p.types) ? p.types : undefined,
          });
        }
      }
    } catch (err: any) {
      errors.push(`Places error: ${err?.message || String(err)}`);
    }
  })();

  const forwardGeocodePromise = (async () => {
    try {
      const url =
        `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
          geocodeAddressParts.join(', ')
        )}&components=country:${market.code.toLowerCase()}&key=${encodeURIComponent(params.apiKey)}`;
      const resp = await fetchWithTimeout(url);
      if (!resp.ok) {
        errors.push(`Geocode HTTP ${resp.status}`);
        return;
      }
      const json: any = await resp.json();
      if (json.status === 'OK' && Array.isArray(json.results)) {
        for (const r of json.results.slice(0, 2)) {
          const loc = r?.geometry?.location;
          if (typeof loc?.lat === 'number' && typeof loc?.lng === 'number') {
            candidates.push({
              source: 'google_geocode',
              name: null,
              formattedAddress: r.formatted_address || '',
              latitude: loc.lat,
              longitude: loc.lng,
              types: Array.isArray(r.types) ? r.types : undefined,
            });
          }
        }
      } else if (json.status && json.status !== 'ZERO_RESULTS') {
        errors.push(`Geocode ${json.status}: ${json.error_message || ''}`);
      }
    } catch (err: any) {
      errors.push(`Geocode error: ${err?.message || String(err)}`);
    }
  })();

  const reverseGeocodePromise = (async () => {
    try {
      const url =
        `https://maps.googleapis.com/maps/api/geocode/json?latlng=${params.submittedLat},${params.submittedLng}&key=${encodeURIComponent(
          params.apiKey
        )}`;
      const resp = await fetchWithTimeout(url);
      if (!resp.ok) {
        errors.push(`Reverse Geocode HTTP ${resp.status}`);
        return;
      }
      const json: any = await resp.json();
      if (json.status === 'OK' && Array.isArray(json.results) && json.results.length > 0) {
        const first = json.results[0];
        const comps = Array.isArray(first.address_components) ? first.address_components : [];
        const countryComp = comps.find(
          (c: any) => Array.isArray(c.types) && c.types.includes('country')
        );
        const localityComp = comps.find(
          (c: any) =>
            Array.isArray(c.types) &&
            (c.types.includes('locality') || c.types.includes('administrative_area_level_1'))
        );
        reverse = {
          source: 'google_geocode',
          formattedAddress: first.formatted_address || '',
          countryCode: countryComp?.short_name || null,
          countryName: countryComp?.long_name || null,
          locality: localityComp?.long_name || null,
        };
      } else if (json.status && json.status !== 'ZERO_RESULTS') {
        errors.push(`Reverse ${json.status}: ${json.error_message || ''}`);
      }
    } catch (err: any) {
      errors.push(`Reverse error: ${err?.message || String(err)}`);
    }
  })();

  await Promise.all([placesPromise, forwardGeocodePromise, reverseGeocodePromise]);

  return {
    candidates,
    reverse,
    errorNote: errors.length > 0 ? errors.join(' | ') : undefined,
  };
}

async function lookupWithNominatim(params: {
  organisationName: string;
  streetAddress: string;
  city?: string | null;
  marketCode: string;
  submittedLat: number;
  submittedLng: number;
}): Promise<{
  candidates: GeoCandidate[];
  reverse: ReverseGeocodeResult | null;
  errorNote?: string;
}> {
  const market = MARKET_COUNTRIES[params.marketCode] || MARKET_COUNTRIES.NG;
  const candidates: GeoCandidate[] = [];
  let reverse: ReverseGeocodeResult | null = null;
  const errors: string[] = [];

  const headers = {
    'User-Agent': 'CarbonFieldSalesTracker/1.0 (location-audit)',
    Accept: 'application/json',
  };

  try {
    const query = [params.streetAddress, params.city || '', market.name].filter(Boolean).join(', ');
    const fwdUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=3&countrycodes=${market.code.toLowerCase()}&q=${encodeURIComponent(
      query
    )}`;
    const fwdResp = await fetchWithTimeout(fwdUrl, { headers });
    if (fwdResp.ok) {
      const results: any[] = await fwdResp.json();
      if (Array.isArray(results)) {
        for (const r of results) {
          const lat = parseFloat(r.lat);
          const lon = parseFloat(r.lon);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            candidates.push({
              source: 'nominatim',
              name: r.name || null,
              formattedAddress: r.display_name || '',
              latitude: lat,
              longitude: lon,
            });
          }
        }
      }
    }
  } catch (err: any) {
    errors.push(`Nominatim search error: ${err?.message || String(err)}`);
  }

  try {
    const revUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&lat=${params.submittedLat}&lon=${params.submittedLng}`;
    const revResp = await fetchWithTimeout(revUrl, { headers });
    if (revResp.ok) {
      const r: any = await revResp.json();
      reverse = {
        source: 'nominatim',
        formattedAddress: r?.display_name || '',
        countryCode: r?.address?.country_code ? String(r.address.country_code).toUpperCase() : null,
        countryName: r?.address?.country || null,
        locality: r?.address?.city || r?.address?.town || r?.address?.state || null,
      };
    }
  } catch (err: any) {
    errors.push(`Nominatim reverse error: ${err?.message || String(err)}`);
  }

  return {
    candidates,
    reverse,
    errorNote: errors.length > 0 ? errors.join(' | ') : undefined,
  };
}

async function analyzeWithOpenAi(params: {
  openAiKey: string;
  model: string;
  marketCode: string;
  organisationName: string;
  branchName: string;
  streetAddress: string;
  city?: string | null;
  submittedLat: number;
  submittedLng: number;
  bestDistanceM: number | null;
  candidates: Array<GeoCandidate & { distanceDiffM: number; companyNameMatch: boolean }>;
  reverseGeocode: ReverseGeocodeResult | null;
  fallback: DeterministicAssessment;
}): Promise<{ assessment: DeterministicAssessment; aiUsed: boolean; fallbackReason?: string }> {
  const market = MARKET_COUNTRIES[params.marketCode] || MARKET_COUNTRIES.NG;
  const promptPayload = {
    market: `${market.name} (${market.code})`,
    submittedClientLocation: {
      companyName: params.organisationName,
      branchName: params.branchName,
      streetAddress: params.streetAddress,
      city: params.city || null,
      submittedPin: {
        latitude: params.submittedLat,
        longitude: params.submittedLng,
      },
    },
    streetAddressAtSubmittedPin: params.reverseGeocode
      ? {
          address: params.reverseGeocode.formattedAddress,
          countryCode: params.reverseGeocode.countryCode,
          locality: params.reverseGeocode.locality,
        }
      : null,
    mapLookupCandidates: params.candidates.slice(0, 4).map((c) => ({
      source: c.source,
      placeName: c.name,
      formattedAddress: c.formattedAddress,
      pinLocation: { latitude: c.latitude, longitude: c.longitude },
      distanceGapMeters: c.distanceDiffM,
      companyNameMatch: c.companyNameMatch,
    })),
    rules: {
      genuine_match:
        'REQUIRED whenever countryMatched is true and distanceGapMeters is strictly below 200 m (< 200 m) — even if the business uses local landmark wording, a nearby corner road name, or a Plus Code at the pin. Treat any in-country map match below 200 m as a genuine match.',
      needs_manual_check:
        'Use ONLY when distanceGapMeters is 200 m or more (200 m–1000 m), or when no map match is within 200 m and the road/area plausibly aligns.',
      flagged_mismatch:
        'Use when submitted GPS pin sits in the wrong country, or >1000 m away from a clear business/street match.',
    },
  };

  try {
    const resp = await fetchWithTimeout(
      'https://api.openai.com/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.openAiKey}`,
        },
        body: JSON.stringify({
          model: params.model,
          temperature: 0.1,
          max_tokens: 320,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'You are a location verification assistant for Carbon Car Care across Nigeria, Zambia, and Malawi. Compare the client company name, address, and submitted GPS pin against the supplied map search results and the street address at the pin. Never invent locations or numbers. CRITICAL RULE: Any in-country location with a map match distance gap strictly below 200 meters (distanceGapMeters < 200) MUST be marked "genuine_match" and described positively in "summary" as matching within the 200 m threshold — NEVER say it does not match or ask for manual verification solely because street, landmark, or Plus Code wording differs within 200 m. Respect local African landmark-style addresses above 200 m so unlisted businesses get needs_manual_check instead of false accusations. Write "summary" in 1 to 2 short, plain-English sentences that a non-technical Country Sales Head can understand right away. NEVER use technical jargon such as "reverse-geocoded", "reverse geocoded", "reverse geocode", "Haversine", "geocoding", "coordinates", "lat/lng", "indexed", "bounding box", or "metadata". Return strict JSON: {"verdict":"genuine_match"|"needs_manual_check"|"flagged_mismatch","confidenceScore":number,"summary":string,"signals":{"companyListedOnMap":boolean,"addressAreaAligned":boolean,"countryMatched":boolean,"keyReason":string}}.',
            },
            {
              role: 'user',
              content: JSON.stringify(promptPayload),
            },
          ],
        }),
      },
      12000
    );

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        assessment: params.fallback,
        aiUsed: false,
        fallbackReason: `OpenAI HTTP ${resp.status}: ${errText.slice(0, 140)}`,
      };
    }

    const data: any = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      return {
        assessment: params.fallback,
        aiUsed: false,
        fallbackReason: 'OpenAI returned empty content',
      };
    }

    const parsed = JSON.parse(content);
    const validVerdicts: AiLocationVerdict[] = [
      'genuine_match',
      'needs_manual_check',
      'flagged_mismatch',
    ];
    let verdict: AiLocationVerdict = validVerdicts.includes(parsed.verdict)
      ? parsed.verdict
      : params.fallback.verdict;

    const hasWithin200mMatch =
      params.fallback.signals.countryMatched &&
      typeof params.bestDistanceM === 'number' &&
      params.bestDistanceM < 200;

    // Hard safety guardrails:
    // 1) Wrong country cannot be marked genuine
    // 2) Any in-country map match strictly below 200 m MUST be marked genuine_match
    if (!params.fallback.signals.countryMatched) {
      verdict = 'flagged_mismatch';
    } else if (hasWithin200mMatch) {
      verdict = 'genuine_match';
    }

    const rawScore = Number(parsed.confidenceScore);
    let confidenceScore = Number.isFinite(rawScore)
      ? Math.max(0, Math.min(100, Math.round(rawScore)))
      : params.fallback.confidenceScore;

    if (hasWithin200mMatch) {
      confidenceScore = Math.max(confidenceScore, params.fallback.confidenceScore);
    }

    let summary =
      typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
        ? parsed.summary.trim()
        : params.fallback.summary;

    const contradictsGenuineMatch =
      /\b(does not match|do not match|doesn't match|not match|mismatch|discrepanc|different street|manually verify|verify manually|manual review|manual check|confirm manually)\b/i.test(
        summary
      );

    if (hasWithin200mMatch && (parsed.verdict !== 'genuine_match' || contradictsGenuineMatch)) {
      summary = params.fallback.summary;
    }

    return {
      aiUsed: true,
      assessment: {
        verdict,
        confidenceScore,
        summary,
        signals: {
          companyListedOnMap: Boolean(
            parsed?.signals?.companyListedOnMap ?? params.fallback.signals.companyListedOnMap
          ),
          addressAreaAligned: hasWithin200mMatch
            ? true
            : Boolean(
                parsed?.signals?.addressAreaAligned ?? params.fallback.signals.addressAreaAligned
              ),
          countryMatched: Boolean(
            params.fallback.signals.countryMatched &&
              (parsed?.signals?.countryMatched ?? true)
          ),
          keyReason:
            typeof parsed?.signals?.keyReason === 'string' && parsed.signals.keyReason.trim()
              ? parsed.signals.keyReason.trim()
              : params.fallback.signals.keyReason,
        },
      },
    };
  } catch (err: any) {
    return {
      assessment: params.fallback,
      aiUsed: false,
      fallbackReason: err?.message || String(err),
    };
  }
}

async function auditBranchLocation(params: {
  supabaseUrl: string;
  serviceKey: string;
  actorId: string;
  branch: any;
  pin: any;
  selectionMethod: LocationAuditSelectionMethod;
  reusePendingCheck?: boolean;
  existingAuditId?: string;
}): Promise<{ record: any | null; error?: string }> {
  const { supabaseUrl, serviceKey, actorId, branch, pin, selectionMethod } = params;

  const submittedLat = Number(pin?.latitude);
  const submittedLng = Number(pin?.longitude);
  if (!Number.isFinite(submittedLat) || !Number.isFinite(submittedLng)) {
    return { record: null, error: 'Selected client branch does not have valid GPS coordinates yet.' };
  }

  const organisationName = branch?.organisations?.name || 'Registered Client';
  const branchName = branch?.branch_name || 'Client Branch';
  const streetAddress = branch?.street_address || branch?.city || 'Registered Address';
  const city = branch?.city || null;
  const marketCode = branch?.market_code || 'NG';

  // Resolve assigned salesperson (prefer pin proposer if salesperson, else branch creator if salesperson)
  const candidateProfileIds = Array.from(
    new Set([pin?.proposed_by, branch?.created_by].filter(Boolean))
  ) as string[];

  let assignedRepId: string | null = null;
  if (candidateProfileIds.length > 0) {
    const profUrl = `${supabaseUrl}/rest/v1/profiles?id=in.(${candidateProfileIds
      .map((id) => encodeURIComponent(id))
      .join(',')})&select=id,role,is_active`;
    const profResp = await fetch(profUrl, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
    });
    if (profResp.ok) {
      const profiles: any[] = await profResp.json();
      const repOrder = [pin?.proposed_by, branch?.created_by].filter(Boolean);
      for (const cid of repOrder) {
        const match = profiles.find((p) => p.id === cid && p.role === 'salesperson');
        if (match) {
          assignedRepId = match.id;
          break;
        }
      }
    }
  }

  // Run Maps lookup (Google Maps primary, Nominatim fallback)
  const googleMapsKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  let geocoderUsed: 'google_maps' | 'nominatim_fallback' | 'none' = 'none';
  let mapNote: string | undefined;
  let candidates: GeoCandidate[] = [];
  let reverseGeocode: ReverseGeocodeResult | null = null;

  if (googleMapsKey) {
    const googleRes = await lookupWithGoogleMaps({
      organisationName,
      branchName,
      streetAddress,
      city,
      marketCode,
      submittedLat,
      submittedLng,
      apiKey: googleMapsKey,
    });
    candidates = googleRes.candidates;
    reverseGeocode = googleRes.reverse;
    mapNote = googleRes.errorNote;
    if (candidates.length > 0 || reverseGeocode) {
      geocoderUsed = 'google_maps';
    }
  }

  // Automatic Nominatim fallback if Google key is missing or returned nothing
  if (candidates.length === 0 && !reverseGeocode) {
    const nomRes = await lookupWithNominatim({
      organisationName,
      streetAddress,
      city,
      marketCode,
      submittedLat,
      submittedLng,
    });
    if (nomRes.candidates.length > 0 || nomRes.reverse) {
      candidates = nomRes.candidates;
      reverseGeocode = nomRes.reverse;
      geocoderUsed = 'nominatim_fallback';
    }
    if (nomRes.errorNote) {
      mapNote = mapNote ? `${mapNote} | ${nomRes.errorNote}` : nomRes.errorNote;
    }
  }

  const enrichedCandidates = candidates.map((c) => ({
    ...c,
    companyNameMatch: isCompanyNameMatch(organisationName, c.name),
    distanceDiffM: calculateLocationDistanceMeters(
      submittedLat,
      submittedLng,
      c.latitude,
      c.longitude
    ),
  }));

  const bestCandidate = pickBestForwardCandidate(
    candidates,
    organisationName,
    submittedLat,
    submittedLng
  );

  const deterministicFallback = assessLocationDeterministically({
    marketCode,
    organisationName,
    branchName,
    streetAddress,
    city,
    bestCandidate,
    reverseGeocode,
  });

  // OpenAI analysis (text-only: company name, address, reverse-geocoded address, candidates — NO photo required)
  const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
  const openAiModel = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
  let finalAssessment = deterministicFallback;
  let aiProvider: 'openai' | 'rule_engine_fallback' = 'rule_engine_fallback';
  let aiFallbackReason: string | undefined;

  if (openAiKey) {
    const aiRes = await analyzeWithOpenAi({
      openAiKey,
      model: openAiModel,
      marketCode,
      organisationName,
      branchName,
      streetAddress,
      city,
      submittedLat,
      submittedLng,
      bestDistanceM: typeof bestCandidate?.distanceDiffM === 'number' ? bestCandidate.distanceDiffM : null,
      candidates: enrichedCandidates,
      reverseGeocode,
      fallback: deterministicFallback,
    });
    finalAssessment = aiRes.assessment;
    aiProvider = aiRes.aiUsed ? 'openai' : 'rule_engine_fallback';
    aiFallbackReason = aiRes.fallbackReason;
  } else {
    aiFallbackReason = 'OPENAI_API_KEY not configured';
  }

  const auditPayload = {
    branch_id: branch.id,
    pin_id: pin?.id || null,
    market_code: marketCode,
    selection_method: selectionMethod,
    assigned_rep_id: assignedRepId,
    audited_by: actorId,
    organisation_name: organisationName,
    branch_name: branchName,
    submitted_address: streetAddress,
    submitted_city: city,
    submitted_lat: submittedLat,
    submitted_lng: submittedLng,
    premises_photo_url: pin?.premises_photo_url || null,
    resolved_place_name: bestCandidate?.name || null,
    resolved_address: bestCandidate?.formattedAddress || null,
    resolved_lat: bestCandidate?.latitude ?? null,
    resolved_lng: bestCandidate?.longitude ?? null,
    reverse_geocoded_address: reverseGeocode?.formattedAddress || null,
    distance_diff_m:
      typeof bestCandidate?.distanceDiffM === 'number'
        ? Math.round(bestCandidate.distanceDiffM * 100) / 100
        : null,
    ai_verdict: finalAssessment.verdict,
    ai_confidence_score: finalAssessment.confidenceScore,
    ai_summary: finalAssessment.summary,
    ai_signals: finalAssessment.signals,
    provider_meta: {
      geocoder: geocoderUsed,
      ai: aiProvider,
      model: aiProvider === 'openai' ? openAiModel : null,
      photoRequired: false,
      mapNote: mapNote || null,
      fallbackReason: aiFallbackReason || null,
    },
    updated_at: new Date().toISOString(),
  };

  // Reuse an explicit audit row on Re-check, or an unresolved pin_approval_check row when re-running before review
  if (params.existingAuditId) {
    const updateResp = await fetch(
      `${supabaseUrl}/rest/v1/client_location_audits?id=eq.${encodeURIComponent(params.existingAuditId)}`,
      {
        method: 'PATCH',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify(auditPayload),
      }
    );
    if (updateResp.ok) {
      const updated = await updateResp.json();
      if (Array.isArray(updated) && updated[0]) {
        return { record: updated[0] };
      }
    }
  }

  if (params.reusePendingCheck && selectionMethod === 'pin_approval_check' && pin?.id) {
    const existingResp = await fetch(
      `${supabaseUrl}/rest/v1/client_location_audits?branch_id=eq.${encodeURIComponent(
        branch.id
      )}&pin_id=eq.${encodeURIComponent(pin.id)}&selection_method=eq.pin_approval_check&review_status=eq.pending_review&select=id&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (existingResp.ok) {
      const existingRows: any[] = await existingResp.json();
      if (existingRows.length > 0) {
        const updateResp = await fetch(
          `${supabaseUrl}/rest/v1/client_location_audits?id=eq.${encodeURIComponent(existingRows[0].id)}`,
          {
            method: 'PATCH',
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
              'Content-Type': 'application/json',
              Prefer: 'return=representation',
            },
            body: JSON.stringify(auditPayload),
          }
        );
        if (updateResp.ok) {
          const updated = await updateResp.json();
          return { record: updated[0] || null };
        }
      }
    }
  }

  const insertResp = await fetch(`${supabaseUrl}/rest/v1/client_location_audits`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({
      ...auditPayload,
      review_status: 'pending_review',
    }),
  });

  if (!insertResp.ok) {
    const errBody = await insertResp.json().catch(() => ({}));
    return {
      record: null,
      error: errBody?.message || 'Failed to save AI location audit record.',
    };
  }

  const inserted = await insertResp.json();
  return { record: inserted[0] || null };
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceKey || !anonKey) {
    console.error('[api/audit/location] Missing required Supabase server environment variables.');
    return res
      .status(500)
      .json({ error: 'The location audit service is temporarily unavailable. Please try again later.' });
  }

  try {
    // 1. Verify caller Bearer token
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }

    const token = authHeader.replace(/^Bearer\s+/i, '');
    const userResp = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
      },
    });

    if (!userResp.ok) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }

    const caller = await userResp.json();
    const callerId = caller.id;

    // 2. Verify active Country Sales Head or HQ Admin role
    const profileResp = await fetch(
      `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(callerId)}&select=role,market_code,is_active`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );

    const profiles = await profileResp.json();
    const callerProfile = Array.isArray(profiles) ? profiles[0] : null;
    if (
      !callerProfile ||
      !callerProfile.is_active ||
      (callerProfile.role !== 'country_sales_head' && callerProfile.role !== 'hq_admin')
    ) {
      return res.status(403).json({
        error: 'Forbidden: Only active Country Sales Heads or HQ Administrators can run AI location audits.',
      });
    }

    const body = req.body || {};
    const action = body.action || 'audit_single';

    // =========================================================================
    // ACTION 1: audit_single (Pin Approval Check or Manual Branch Location Check)
    // =========================================================================
    if (action === 'audit_single') {
      const branchId = body.branchId;
      const pinId = body.pinId;
      const selectionMethod: LocationAuditSelectionMethod =
        body.selectionMethod === 'pin_approval_check'
          ? 'pin_approval_check'
          : body.selectionMethod === 'random_5pct'
          ? 'random_5pct'
          : 'manual_check';

      if (!branchId && !pinId) {
        return res.status(400).json({ error: 'branchId or pinId is required.' });
      }

      let resolvedBranchId = branchId;
      let targetPin: any = null;

      if (pinId) {
        const pinResp = await fetch(
          `${supabaseUrl}/rest/v1/branch_location_pins?id=eq.${encodeURIComponent(
            pinId
          )}&select=id,branch_id,latitude,longitude,status,is_active,proposed_by,proposed_at,premises_photo_url,version_number`,
          {
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
            },
          }
        );
        const pinRows = pinResp.ok ? await pinResp.json() : [];
        if (pinRows.length > 0) {
          targetPin = pinRows[0];
          resolvedBranchId = resolvedBranchId || targetPin.branch_id;
        }
      }

      if (!resolvedBranchId) {
        return res.status(404).json({ error: 'Target client location pin was not found.' });
      }

      const branchResp = await fetch(
        `${supabaseUrl}/rest/v1/branches?id=eq.${encodeURIComponent(
          resolvedBranchId
        )}&select=id,branch_name,street_address,city,market_code,operating_status,created_by,organisations(id,name),branch_location_pins(id,latitude,longitude,status,is_active,proposed_by,proposed_at,premises_photo_url,version_number)`,
        {
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
          },
        }
      );

      const branchRows = branchResp.ok ? await branchResp.json() : [];
      const branch = Array.isArray(branchRows) ? branchRows[0] : null;
      if (!branch) {
        return res.status(404).json({ error: 'Target client branch could not be found.' });
      }

      if (
        callerProfile.role === 'country_sales_head' &&
        branch.market_code !== callerProfile.market_code
      ) {
        return res.status(403).json({
          error: 'Unauthorized: Country Sales Heads can only audit locations within their assigned market.',
        });
      }

      if (!targetPin) {
        const pins = Array.isArray(branch.branch_location_pins) ? branch.branch_location_pins : [];
        targetPin =
          pins.find((p: any) => p.is_active && p.status === 'approved') ||
          pins.find((p: any) => p.status === 'pending_approval' || p.status === 'pending_review') ||
          pins.sort((a: any, b: any) => (b.version_number || 0) - (a.version_number || 0))[0] ||
          null;
      }

      if (!targetPin) {
        return res.status(400).json({
          error: 'This client site does not have a submitted GPS pin to audit yet.',
        });
      }

      const { record, error } = await auditBranchLocation({
        supabaseUrl,
        serviceKey,
        actorId: callerId,
        branch,
        pin: targetPin,
        selectionMethod,
        reusePendingCheck: !body.forceRefresh,
        existingAuditId: typeof body.auditId === 'string' ? body.auditId : undefined,
      });

      if (error || !record) {
        return res.status(500).json({ error: error || 'Failed to complete AI location audit.' });
      }

      return res.status(200).json({ success: true, data: record });
    }

    // =========================================================================
    // ACTION 2: run_5pct_sample (5% Random Sample of Un-audited Registered Locations)
    // =========================================================================
    if (action === 'run_5pct_sample') {
      const targetMarket =
        callerProfile.role === 'country_sales_head'
          ? callerProfile.market_code
          : body.marketCode || 'ALL';

      let branchQuery = `${supabaseUrl}/rest/v1/branches?operating_status=eq.active&select=id,branch_name,street_address,city,market_code,operating_status,created_by,organisations(id,name),branch_location_pins(id,latitude,longitude,status,is_active,proposed_by,proposed_at,premises_photo_url,version_number)&order=created_at.desc`;
      if (targetMarket && targetMarket !== 'ALL') {
        branchQuery += `&market_code=eq.${encodeURIComponent(targetMarket)}`;
      }

      let auditQuery = `${supabaseUrl}/rest/v1/client_location_audits?select=branch_id`;
      if (targetMarket && targetMarket !== 'ALL') {
        auditQuery += `&market_code=eq.${encodeURIComponent(targetMarket)}`;
      }

      const [branchesResp, auditsResp] = await Promise.all([
        fetch(branchQuery, {
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
        }),
        fetch(auditQuery, {
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
        }),
      ]);

      if (!branchesResp.ok || !auditsResp.ok) {
        return res.status(500).json({
          error: 'Unable to load registered client locations for sampling. Please try again.',
        });
      }

      const allBranches: any[] = await branchesResp.json();
      const existingAudits: any[] = await auditsResp.json();
      const auditedBranchIds = new Set(existingAudits.map((a) => a.branch_id));

      const eligibleBranches = (allBranches || [])
        .map((b) => {
          const pins = Array.isArray(b.branch_location_pins) ? b.branch_location_pins : [];
          const activePin =
            pins.find((p: any) => p.is_active && p.status === 'approved') ||
            pins.find((p: any) => p.status === 'approved') ||
            pins[0];
          return { branch: b, pin: activePin };
        })
        .filter(
          ({ branch, pin }) =>
            !auditedBranchIds.has(branch.id) &&
            pin &&
            Number.isFinite(Number(pin.latitude)) &&
            Number.isFinite(Number(pin.longitude))
        );

      if (eligibleBranches.length === 0) {
        return res.status(200).json({
          success: true,
          sampledCount: 0,
          totalUnaudited: 0,
          remainingUnaudited: 0,
          data: [],
        });
      }

      // 5% of un-audited active registered locations (at least 1, capped at 10 per invocation for safe serverless latency)
      const desiredSampleSize = Math.max(1, Math.round(eligibleBranches.length * 0.05));
      const batchLimit = Math.min(desiredSampleSize, 10);
      const shuffled = [...eligibleBranches].sort(() => 0.5 - Math.random());
      const selected = shuffled.slice(0, batchLimit);

      const createdRecords: any[] = [];
      for (let i = 0; i < selected.length; i += 3) {
        const chunk = selected.slice(i, i + 3);
        const results = await Promise.all(
          chunk.map(({ branch, pin }) =>
            auditBranchLocation({
              supabaseUrl,
              serviceKey,
              actorId: callerId,
              branch,
              pin,
              selectionMethod: 'random_5pct',
            })
          )
        );
        for (const r of results) {
          if (r.record) createdRecords.push(r.record);
        }
      }

      return res.status(200).json({
        success: true,
        sampledCount: createdRecords.length,
        totalUnaudited: eligibleBranches.length,
        remainingUnaudited: Math.max(0, eligibleBranches.length - createdRecords.length),
        data: createdRecords,
      });
    }

    return res.status(400).json({ error: `Unknown audit action: ${action}` });
  } catch (err: any) {
    console.error('[api/audit/location] Unexpected error:', err);
    return res.status(500).json({
      error: 'Unable to run AI location audit right now. Please try again.',
    });
  }
}
