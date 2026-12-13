// Checking what an admin types when creating or editing a run.

const SLUG = /^[a-z0-9][a-z0-9-]{2,59}$/;

const STATUSES = ['draft', 'published', 'unlisted', 'closed']; // unlisted = on sale, but only via its direct link

function parseStart(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value); // admin page sends e.g. 2026-12-13T05:30:00+05:30
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

/** Merge admin input over an existing event (or defaults) and validate the result. */
export function validateEvent(input, base = {}) {
  const errors = {};
  const pick = (k) => (k in input ? input[k] : base[k]);
  const text = (k, max, { required = false } = {}) => {
    const v = pick(k);
    const s = v === undefined || v === null ? '' : String(v).trim();
    if (required && !s) errors[k] = 'Required';
    if (s.length > max) errors[k] = `Too long (max ${max})`;
    return s;
  };

  const slug = base.slug || String(input.slug ?? '').trim().toLowerCase();
  if (!SLUG.test(slug)) errors.slug = 'Use 3-60 lowercase letters, numbers and dashes';

  const title = text('title', 120, { required: true });
  if (title && title.length < 3) errors.title = 'Too short';
  const description = text('description', 4000);
  const location_name = text('location_name', 120);
  const location_address = text('location_address', 300);

  // The photo is either a link (https:// or /path, capped at 500 chars) or an uploaded image the
  // admin page has already shrunk into a data: URL (base64; allowed up to ~1 MB after compression).
  const imageRaw = pick('image_url');
  const image = imageRaw === undefined || imageRaw === null ? '' : String(imageRaw).trim();
  const isDataImage = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(image);
  if (image && isDataImage) {
    if (image.length > 1_400_000) errors.image_url = 'That image is too large — use a smaller photo';
  } else if (image && !/^(https:\/\/|\/)/.test(image)) {
    errors.image_url = 'Use an https:// link, a path starting with /, or upload a photo';
  } else if (image.length > 500) {
    errors.image_url = 'Link is too long (max 500)';
  }
  const map = text('map_url', 500);
  if (map && !/^https:\/\//.test(map)) errors.map_url = 'Use an https:// link';

  let starts_at = 'starts_at' in input ? parseStart(input.starts_at) : base.starts_at;
  if (!Number.isInteger(starts_at) || starts_at < 1_000_000_000) errors.starts_at = 'Enter a valid date and time';

  // Admin works in rupees; we store paise. A run sells 1 to 4 ticket types (e.g. Standard 300, Basic 200).
  let price = base.price ?? 0;
  let ticket_types = base.ticket_types ?? '[]';
  if ('ticket_types' in input) {
    const list = Array.isArray(input.ticket_types) ? input.ticket_types : null;
    if (!list || list.length < 1 || list.length > 4) errors.ticket_types = 'Add 1 to 4 ticket types';
    else {
      const types = [];
      let problem = '';
      list.forEach((t, i) => {
        const name = String(t?.name ?? '').trim();
        const raw = t?.price_rupees;
        const rupees = (raw === null || raw === undefined || String(raw).trim() === '') ? NaN : Number(raw); // empty is NOT free
        if (!name || name.length > 40) problem = 'Each ticket needs a name (up to 40 letters)';
        else if (!Number.isFinite(rupees) || rupees < 0 || rupees > 50000) problem = 'Each price must be from 0 to 50000';
        else types.push({ id: `t${i + 1}`, name, price: Math.round(rupees * 100) });
      });
      if (problem) errors.ticket_types = problem;
      else { ticket_types = JSON.stringify(types); price = Math.min(...types.map((t) => t.price)); }
    }
  } else if ('price_rupees' in input) {
    const rupees = Number(input.price_rupees);
    if (!Number.isFinite(rupees) || rupees < 0 || rupees > 50000) errors.price_rupees = 'Enter 0 to 50000';
    else { price = Math.round(rupees * 100); ticket_types = '[]'; }
  }

  const int = (k, def, min, max) => {
    const v = k in input ? Number(input[k]) : (base[k] ?? def);
    if (!Number.isInteger(v) || v < min || v > max) { errors[k] = `Enter a whole number from ${min} to ${max}`; return def; }
    return v;
  };
  const capacity = int('capacity', 0, 0, 5000);
  const max_per_order = int('max_per_order', 4, 1, 10);

  const status = 'status' in input ? input.status : (base.status ?? 'draft');
  if (!STATUSES.includes(status)) errors.status = 'Must be draft, published or closed';

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { slug, title, description, image_url: image || null, location_name, location_address,
      map_url: map || null, starts_at, price, ticket_types, capacity, max_per_order, status },
  };
}
