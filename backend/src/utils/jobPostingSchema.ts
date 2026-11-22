/**
 * Backend JobPosting Structured Data Generator
 * Fully aligned with frontend and Google for Jobs specifications
 */

export const INDIAN_CITY_TO_REGION: Record<string, string> = {
  noida: 'Uttar Pradesh',
  'greater noida': 'Uttar Pradesh',
  lucknow: 'Uttar Pradesh',
  ghaziabad: 'Uttar Pradesh',
  kanpur: 'Uttar Pradesh',
  agra: 'Uttar Pradesh',
  varanasi: 'Uttar Pradesh',
  prayagraj: 'Uttar Pradesh',
  meerut: 'Uttar Pradesh',
  bareilly: 'Uttar Pradesh',
  aligarh: 'Uttar Pradesh',
  moradabad: 'Uttar Pradesh',
  gorakhpur: 'Uttar Pradesh',
  ayodhya: 'Uttar Pradesh',

  gurugram: 'Haryana',
  gurgaon: 'Haryana',
  faridabad: 'Haryana',
  panipat: 'Haryana',
  ambala: 'Haryana',
  karnal: 'Haryana',
  rohtak: 'Haryana',
  hisar: 'Haryana',
  sonipat: 'Haryana',
  panchkula: 'Haryana',

  delhi: 'Delhi',
  'new delhi': 'Delhi',

  mumbai: 'Maharashtra',
  pune: 'Maharashtra',
  nagpur: 'Maharashtra',
  nashik: 'Maharashtra',
  thane: 'Maharashtra',
  aurangabad: 'Maharashtra',
  'chhatrapati sambhajinagar': 'Maharashtra',
  solapur: 'Maharashtra',
  navi_mumbai: 'Maharashtra',
  'navi mumbai': 'Maharashtra',

  bengaluru: 'Karnataka',
  bangalore: 'Karnataka',
  mysuru: 'Karnataka',
  mysore: 'Karnataka',
  hubballi: 'Karnataka',
  mangalore: 'Karnataka',
  mangaluru: 'Karnataka',
  belagavi: 'Karnataka',

  hyderabad: 'Telangana',
  secunderabad: 'Telangana',
  warangal: 'Telangana',
  visakhapatnam: 'Andhra Pradesh',
  vizag: 'Andhra Pradesh',
  vijayawada: 'Andhra Pradesh',
  guntur: 'Andhra Pradesh',
  tirupati: 'Andhra Pradesh',

  chennai: 'Tamil Nadu',
  coimbatore: 'Tamil Nadu',
  madurai: 'Tamil Nadu',
  tiruchirappalli: 'Tamil Nadu',
  trichy: 'Tamil Nadu',
  salem: 'Tamil Nadu',

  kolkata: 'West Bengal',
  howrah: 'West Bengal',
  siliguri: 'West Bengal',
  durgapur: 'West Bengal',
  asansol: 'West Bengal',

  ahmedabad: 'Gujarat',
  surat: 'Gujarat',
  vadodara: 'Gujarat',
  rajkot: 'Gujarat',
  bhavnagar: 'Gujarat',
  gandhinagar: 'Gujarat',

  jaipur: 'Rajasthan',
  jodhpur: 'Rajasthan',
  udaipur: 'Rajasthan',
  kota: 'Rajasthan',
  ajmer: 'Rajasthan',
  bikaner: 'Rajasthan',

  indore: 'Madhya Pradesh',
  bhopal: 'Madhya Pradesh',
  gwalior: 'Madhya Pradesh',
  jabalpur: 'Madhya Pradesh',
  ujjain: 'Madhya Pradesh',

  patna: 'Bihar',
  gaya: 'Bihar',
  bhagalpur: 'Bihar',
  muzaffarpur: 'Bihar',
  ranchi: 'Jharkhand',
  jamshedpur: 'Jharkhand',
  dhanbad: 'Jharkhand',
  bokaro: 'Jharkhand',

  chandigarh: 'Chandigarh',
  mohali: 'Punjab',
  ludhiana: 'Punjab',
  amritsar: 'Punjab',
  jalandhar: 'Punjab',
  dehradun: 'Uttarakhand',
  haridwar: 'Uttarakhand',
  shimla: 'Himachal Pradesh',
  jammu: 'Jammu and Kashmir',
  srinagar: 'Jammu and Kashmir',

  kochi: 'Kerala',
  cochin: 'Kerala',
  thiruvananthapuram: 'Kerala',
  trivandrum: 'Kerala',
  kozhikode: 'Kerala',
  calicut: 'Kerala',

  bhubaneswar: 'Odisha',
  cuttack: 'Odisha',
  rourkela: 'Odisha',
  guwahati: 'Assam',
};

export function normalizeEmploymentType(raw?: unknown): string {
  const str = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (str.includes('PART_TIME') || str.includes('PARTTIME')) return 'PART_TIME';
  if (str.includes('CONTRACT') || str.includes('CONTRACTOR')) return 'CONTRACTOR';
  if (str.includes('INTERN')) return 'INTERN';
  if (str.includes('TEMPORARY') || str.includes('TEMP')) return 'TEMPORARY';
  if (str.includes('VOLUNTEER')) return 'VOLUNTEER';
  if (str.includes('PER_DIEM')) return 'PER_DIEM';
  return 'FULL_TIME';
}

export interface ParsedJobLocation {
  isRemote: boolean;
  isPanIndia: boolean;
  addressLocality?: string;
  streetAddress?: string;
  addressRegion?: string;
  addressCountry: string;
}

export function parseJobLocation(locationRaw?: unknown, workModeRaw?: unknown): ParsedJobLocation {
  const workModeStr = String(workModeRaw || '').trim().toLowerCase();
  const locStr = String(locationRaw || '').trim();

  const isRemote =
    workModeStr.includes('remote') ||
    workModeStr.includes('wfh') ||
    workModeStr.includes('work from home') ||
    workModeStr.includes('work-from-home') ||
    locStr.toLowerCase().includes('remote') ||
    locStr.toLowerCase().includes('work from home');

  const isPanIndia =
    /^pan[- ]?india$/i.test(locStr) ||
    locStr.toLowerCase() === 'all india' ||
    locStr.toLowerCase() === 'across india';

  if (isPanIndia) {
    return {
      isRemote,
      isPanIndia: true,
      addressCountry: 'IN',
    };
  }

  let addressLocality = '';
  let streetAddress: string | undefined = undefined;
  let addressRegion: string | undefined = undefined;

  if (locStr) {
    const parts = locStr.split(',').map((p) => p.trim()).filter(Boolean);
    const firstPart = parts[0] || '';
    const secondPart = parts[1] || '';

    const sectorMatch = firstPart.match(/^([a-zA-Z\s]+?)\s+(sector\s*\d+[a-zA-Z]?|\d{2,3})$/i);
    if (sectorMatch) {
      addressLocality = sectorMatch[1].trim();
      const sec = sectorMatch[2].trim();
      streetAddress = /^sector/i.test(sec) ? sec : `Sector ${sec}`;
    } else {
      addressLocality = firstPart;
    }

    const lookupKey = addressLocality.toLowerCase();
    if (INDIAN_CITY_TO_REGION[lookupKey]) {
      addressRegion = INDIAN_CITY_TO_REGION[lookupKey];
    } else if (secondPart) {
      addressRegion = secondPart;
    }
  }

  return {
    isRemote,
    isPanIndia: false,
    ...(addressLocality ? { addressLocality } : {}),
    ...(streetAddress ? { streetAddress } : {}),
    ...(addressRegion ? { addressRegion } : {}),
    addressCountry: 'IN',
  };
}

export interface ParsedJobSalary {
  hasSalary: boolean;
  currency: 'INR';
  unitText: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR';
  minValue?: number;
  maxValue?: number;
  value?: number;
  rawText?: string;
}

export function parseJobSalary(
  salaryMinRaw?: unknown,
  salaryMaxRaw?: unknown,
  salaryTextRaw?: unknown
): ParsedJobSalary | null {
  const text = String(salaryTextRaw || '').trim();
  const lowerText = text.toLowerCase();

  const isUndisclosed =
    /competitive/i.test(lowerText) ||
    /best in industry/i.test(lowerText) ||
    /not disclosed/i.test(lowerText) ||
    /not specified/i.test(lowerText) ||
    /negotiable/i.test(lowerText) ||
    /as per norms/i.test(lowerText) ||
    /as per company/i.test(lowerText);

  let minNum = Number(salaryMinRaw);
  let maxNum = Number(salaryMaxRaw);

  if (!Number.isFinite(minNum) || minNum <= 0) {
    const numbersInText = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
    if (numbersInText && numbersInText.length > 0) {
      minNum = Number(numbersInText[0]);
      if (numbersInText.length > 1) {
        maxNum = Number(numbersInText[1]);
      }
    }
  }

  if ((!Number.isFinite(minNum) || minNum <= 0) && (!Number.isFinite(maxNum) || maxNum <= 0)) {
    return null;
  }

  if (isUndisclosed && (!minNum || minNum <= 0)) {
    return null;
  }

  let unitText: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR' = 'MONTH';

  if (lowerText.includes('hour') || lowerText.includes('/hr') || lowerText.includes('per hour')) {
    unitText = 'HOUR';
  } else if (lowerText.includes('day') || lowerText.includes('/day') || lowerText.includes('per day')) {
    unitText = 'DAY';
  } else if (lowerText.includes('week') || lowerText.includes('/week') || lowerText.includes('per week')) {
    unitText = 'WEEK';
  } else if (
    lowerText.includes('lpa') ||
    lowerText.includes('lakh') ||
    lowerText.includes('lac') ||
    lowerText.includes('annum') ||
    lowerText.includes('per year') ||
    lowerText.includes('/year') ||
    lowerText.includes('p.a.') ||
    lowerText.includes(' pa')
  ) {
    unitText = 'YEAR';
  } else if (
    lowerText.includes('month') ||
    lowerText.includes('/mo') ||
    lowerText.includes('/month') ||
    lowerText.includes('per month') ||
    lowerText.includes('pm') ||
    lowerText.includes('p.m.')
  ) {
    unitText = 'MONTH';
  } else {
    if (minNum > 0 && minNum <= 100) {
      unitText = 'YEAR';
    } else if (minNum >= 4000 && minNum < 100000) {
      unitText = 'MONTH';
    } else if (minNum >= 100000) {
      unitText = 'YEAR';
    }
  }

  let finalMin = minNum > 0 ? minNum : undefined;
  let finalMax = maxNum > 0 ? maxNum : undefined;

  if (unitText === 'YEAR') {
    if (finalMin !== undefined && finalMin <= 100) {
      finalMin = Math.round(finalMin * 100000);
    }
    if (finalMax !== undefined && finalMax <= 100) {
      finalMax = Math.round(finalMax * 100000);
    }
  }

  if (finalMin !== undefined && finalMax !== undefined && finalMin > finalMax) {
    const temp = finalMin;
    finalMin = finalMax;
    finalMax = temp;
  }

  if (finalMin !== undefined && finalMax !== undefined && finalMin === finalMax) {
    return {
      hasSalary: true,
      currency: 'INR',
      unitText,
      value: finalMin,
      rawText: text || undefined,
    };
  }

  if (finalMin !== undefined && finalMax === undefined) {
    return {
      hasSalary: true,
      currency: 'INR',
      unitText,
      value: finalMin,
      rawText: text || undefined,
    };
  }

  return {
    hasSalary: true,
    currency: 'INR',
    unitText,
    minValue: finalMin,
    maxValue: finalMax,
    rawText: text || undefined,
  };
}

export function buildBackendJobPostingJsonLd(job: any, siteOrigin = 'https://www.orricaedge.com'): Record<string, any> | null {
  if (job.status && job.status !== 'PUBLISHED') {
    return null;
  }

  if (job.closingDate && new Date(job.closingDate).getTime() < Date.now()) {
    return null;
  }

  const slug = job.slug || job.jobCode || job.id;
  const canonicalUrl = `${siteOrigin.replace(/\/+$/, '')}/jobs/${encodeURIComponent(slug)}`;
  const companyName = job.client?.companyName || 'Orrica Edge Recruitment Solutions';
  const companyWebsite = job.client?.website || 'https://www.orricaedge.com';
  const companyLogo = job.client?.logoUrl || `${siteOrigin}/icons/icon-192x192.png`;

  const loc = parseJobLocation(job.location, job.workMode);
  const salary = parseJobSalary(job.salaryMin, job.salaryMax, job.salaryText);
  const empType = normalizeEmploymentType(job.employmentType);

  const schema: Record<string, any> = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: job.title,
    description: job.contentHtml || job.descriptionHtml || job.description || `<p>${job.title}</p>`,
    identifier: {
      '@type': 'PropertyValue',
      name: 'Orrica Edge',
      value: String(job.jobCode || job.id),
    },
    datePosted: job.publishedAt ? new Date(job.publishedAt).toISOString() : new Date(job.createdAt).toISOString(),
    ...(job.closingDate ? { validThrough: new Date(job.closingDate).toISOString() } : {}),
    employmentType: empType,
    hiringOrganization: {
      '@type': 'Organization',
      name: companyName,
      sameAs: companyWebsite,
      logo: companyLogo,
    },
    directApply: true,
    url: canonicalUrl,
  };

  if (loc.isRemote) {
    schema.jobLocationType = 'TELECOMMUTE';
    schema.applicantLocationRequirements = {
      '@type': 'Country',
      name: 'India',
    };
    if (loc.addressLocality) {
      schema.jobLocation = {
        '@type': 'Place',
        address: {
          '@type': 'PostalAddress',
          addressLocality: loc.addressLocality,
          ...(loc.streetAddress ? { streetAddress: loc.streetAddress } : {}),
          ...(loc.addressRegion ? { addressRegion: loc.addressRegion } : {}),
          addressCountry: 'IN',
        },
      };
    }
  } else {
    schema.jobLocation = {
      '@type': 'Place',
      address: {
        '@type': 'PostalAddress',
        ...(loc.addressLocality ? { addressLocality: loc.addressLocality } : {}),
        ...(loc.streetAddress ? { streetAddress: loc.streetAddress } : {}),
        ...(loc.addressRegion ? { addressRegion: loc.addressRegion } : {}),
        addressCountry: 'IN',
      },
    };
  }

  if (salary && salary.hasSalary) {
    if (salary.value !== undefined) {
      schema.baseSalary = {
        '@type': 'MonetaryAmount',
        currency: 'INR',
        value: {
          '@type': 'QuantitativeValue',
          value: salary.value,
          unitText: salary.unitText,
        },
      };
    } else if (salary.minValue !== undefined || salary.maxValue !== undefined) {
      schema.baseSalary = {
        '@type': 'MonetaryAmount',
        currency: 'INR',
        value: {
          '@type': 'QuantitativeValue',
          ...(salary.minValue !== undefined ? { minValue: salary.minValue } : {}),
          ...(salary.maxValue !== undefined ? { maxValue: salary.maxValue } : {}),
          unitText: salary.unitText,
        },
      };
    }
  }

  if (job.vacancies && Number(job.vacancies) > 1) {
    schema.totalJobOpenings = Number(job.vacancies);
  }

  if (job.experienceMin !== undefined && Number.isFinite(Number(job.experienceMin))) {
    schema.experienceRequirements = {
      '@type': 'OccupationalExperienceRequirements',
      monthsOfExperience: Math.round(Number(job.experienceMin) * 12),
    };
  }

  if (Array.isArray(job.skills) && job.skills.length > 0) {
    schema.skills = job.skills.join(', ');
  }

  return schema;
}

