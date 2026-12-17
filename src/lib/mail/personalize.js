'use strict';
// Template personalization. Missing values become natural fallbacks — never blanks or raw {{variables}}.
const VARIABLES = {
  first_name: { label: 'First name', fallback: 'there' },
  business_name: { label: 'Business name', fallback: 'your business' },
  industry: { label: 'Industry', fallback: 'your line of work' },
  city: { label: 'City', fallback: 'your area' },
  state: { label: 'State', fallback: 'your area' },
  website: { label: 'Website', fallback: 'your website' },
  sender_name: { label: 'Sender name', fallback: 'the Contractor Print Supply team' },
  order_form_url: { label: 'Website order form URL', fallback: 'our website' },
  unsubscribe_url: { label: 'Unsubscribe URL', fallback: '' },
};

const VAR_RE = /\{\{\s*([a-zA-Z_]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;

const BUSINESS_WORDS = /\b(llc|inc|co|company|corp|services?|construction|roofing|landscaping|lawn|tree|plumbing|electric(al)?|hvac|painting|concrete|fencing|excavation|contractors?|group|enterprises?)\b/i;

function titleCase(s) {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

// "PAT SMITH" -> "Pat"; "Acme Roofing LLC" -> '' (not a person's name)
function firstNameFrom(contactName) {
  const s = String(contactName || '').replace(/[^\p{L}\p{M}' .-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!s || BUSINESS_WORDS.test(s)) return '';
  let first = s.split(' ')[0].replace(/\.$/, '');
  if (/^(mr|mrs|ms|dr|miss)$/i.test(first)) first = s.split(' ')[1] || '';
  if (first.length < 2) return '';
  if (first === first.toUpperCase() || first === first.toLowerCase()) first = titleCase(first);
  return first;
}

function industryPhrase(industry) {
  const s = String(industry || '').trim();
  if (!s || /^other$/i.test(s)) return '';
  return s.toLowerCase();
}

function prospectVars(prospect, { senderName, orderFormUrl, unsubscribeUrl } = {}) {
  const p = prospect || {};
  return {
    first_name: firstNameFrom(p.contact_name),
    business_name: (p.business_name || '').trim(),
    industry: industryPhrase(p.industry),
    city: (p.city || '').trim(),
    state: (p.state || '').trim(),
    website: (p.website || '').trim(),
    sender_name: (senderName || '').trim(),
    order_form_url: orderFormUrl || '',
    unsubscribe_url: unsubscribeUrl || '',
  };
}

// Unknown variable names in a template (used to validate templates on save).
function unknownVariables(...texts) {
  const bad = new Set();
  for (const t of texts) {
    for (const m of String(t || '').matchAll(VAR_RE)) if (!VARIABLES[m[1].toLowerCase()]) bad.add(m[1]);
  }
  return [...bad];
}

function render(template, vars, { singleLine = false } = {}) {
  let out = String(template || '').replace(VAR_RE, (_, name, explicitFallback) => {
    const key = name.toLowerCase();
    const val = vars[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') return String(val);
    if (explicitFallback !== undefined) return explicitFallback;
    return VARIABLES[key] ? VARIABLES[key].fallback : '';
  });
  // Tidy artifacts a fallback can leave ("Hey ," / double spaces / space before punctuation)
  out = out.replace(/[ \t]+([,.!?])/g, '$1').replace(/[ \t]{2,}/g, ' ');
  if (singleLine) out = out.replace(/\s+/g, ' ').trim();
  else out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

function renderTemplate({ subject, body }, vars) {
  return { subject: render(subject, vars, { singleLine: true }).slice(0, 250), body: render(body, vars) };
}

module.exports = { VARIABLES, firstNameFrom, prospectVars, unknownVariables, render, renderTemplate };
