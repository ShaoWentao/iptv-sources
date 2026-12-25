import fs from 'node:fs';
import path from 'node:path';
import { generateMulticast } from './unicom-multicast.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const input = args.input;
const secondaryInput = args['input-secondary'];
const outputDir = args.output || 'm3u';
const upstreamSha = String(args['upstream-sha'] || 'unknown');
const secondarySha = String(args['secondary-sha'] || 'unknown');

if (!input) throw new Error('Missing --input');
if (!secondaryInput) throw new Error('Missing --input-secondary');

function readText(filename) {
  return fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');
}

function esc(value) {
  return String(value).replace(/"/g, "'");
}

function isUnicomIptvUrl(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return false;
    const hostOk = /^120\.87\.\d{1,3}\.\d{1,3}$/.test(url.hostname)
      || url.hostname === '112.89.121.23'
      || /^112\.89\.33\.(?:4|6|7|8|9)$/.test(url.hostname)
      || url.hostname === '112.89.35.70'
      || /^112\.89\.121\.(?:21|22|24)$/.test(url.hostname)
      || /^112\.89\.77\.(?:21|22|23|24)$/.test(url.hostname)
      || url.hostname === '112.89.33.5';
    if (!hostOk) return false;
    return url.pathname.includes('/PLTV/88888973/224/') && /\.m3u8$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function streamFormatCode(value) {
  try {
    const url = new URL(value);
    const match = url.search.match(/[?&]fmt=ts2hls,([^,&]+)/i);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function qualityFromEntry(urlValue, ...parts) {
  const text = parts.filter(Boolean).join(' ');

  // Explicit 4K metadata wins because a few upstream 4K entries still use fmt=244.
  if (/4K|UHD|2160P|3840\s*[x×]\s*2160|超高清/i.test(text)) return '4k';

  // Guangdong Unicom PLTV uses fmt=244 for the 1080-class stream.
  // fmt=504/744 are the lower-resolution variants that were previously
  // being kept because upstream labels called them "高清".
  const fmt = streamFormatCode(urlValue);
  if (fmt === '244') return 'hd';
  if (fmt === '504' || fmt === '744') return 'sd';

  if (/1080P|1920\s*[x×]\s*1080|FHD|高清|\bHD\b/i.test(text)) return 'hd';
  if (/720P|1280\s*[x×]\s*720|标清|\bSD\b/i.test(text)) return 'sd';
  return 'normal';
}

const QUALITY_SCORE = { normal: 0, sd: 1, hd: 2, '4k': 3 };

function betterQuality(a, b) {
  return QUALITY_SCORE[a] >= QUALITY_SCORE[b] ? a : b;
}

function stripQualitySuffix(name) {
  return String(name || '')
    .replace(/\s+/g, ' ')
    .replace(/(?:4K\s*超高清|4K|UHD|超高清|高清)\s*$/i, '')
    .trim();
}

function canonicalSecondaryName({ tvgName, tvgId, displayName }) {
  const display = String(displayName || '').trim();
  if (/^广东4K(?:超高清)?$/i.test(display)) return '广东4K';
  return String(tvgName || tvgId || stripQualitySuffix(display)).trim();
}

function mapRegularGroup(group) {
  const value = String(group || '').trim();
  if (!value || /4K|超高清/i.test(value)) return null;
  if (/央视/.test(value)) return '央视';
  if (/卫视/.test(value)) return '卫视';
  if (/广东/.test(value)) return '广东';
  if (/地方/.test(value)) return '地方';
  if (/IPTV特色/.test(value)) return 'IPTV特色';
  if (/专业/.test(value)) return '专业';
  return value;
}

const GUANGDONG_CHANNELS = new Set([
  '广东经济科教',
  '广东体育',
  '广东珠江',
  '广东民生',
  '广东影视',
  '广东新闻',
  '广东少儿',
  '广东现代教育',
  '嘉佳卡通',
  '岭南戏曲',
  '南方购物',
  '大湾区卫视',
  '广东移动',
  '广东4K',
  '广东房产',
]);

const PROFESSIONAL_CHANNELS = new Set(['金鹰纪实']);
const LOCAL_CITY_PREFIX = /^(?:佛山|中山|河源|惠州|汕头|珠海|江门|肇庆|清远|韶关|梅州|湛江|茂名|阳江|云浮|潮州|揭阳)/;

function inferGroup(name) {
  const value = String(name || '');
  if (/^(?:CCTV|CGTN)|央视/.test(value)) return '央视';
  if (GUANGDONG_CHANNELS.has(value)) return '广东';
  if (/^CETV|教育|中学生|国学/.test(value)) return '教育';
  if (/(?:少儿|卡通|动漫)/.test(value) || value === '哈哈炫动') return '少儿';
  if (PROFESSIONAL_CHANNELS.has(value)) return '专业';
  if (/卫视$/.test(value)) return '卫视';
  if (LOCAL_CITY_PREFIX.test(value)) return '地方';
  return '其他';
}

function normalizeRegularGroup(name, upstreamGroup) {
  const inferred = inferGroup(name);
  if (inferred !== '其他') return inferred;
  return upstreamGroup || '其他';
}

function parsePrimary(text) {
  const accepted = [];
  let group = '其他';
  let parsedEntries = 0;
  let rejectedNonUnicom = 0;
  let index = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const comma = line.indexOf(',');
    if (comma < 1) continue;
    const name = line.slice(0, comma).trim();
    const value = line.slice(comma + 1).trim();
    if (value === '#genre#') {
      group = name || '其他';
      continue;
    }
    if (!/^https?:\/\//i.test(value)) continue;
    parsedEntries += 1;
    if (!isUnicomIptvUrl(value)) {
      rejectedNonUnicom += 1;
      continue;
    }
    accepted.push({
      name,
      url: value,
      source: 'xisohi',
      sourcePriority: 0,
      index: index++,
      groupCandidate: mapRegularGroup(group) || group || '其他',
      quality: qualityFromEntry(value, name, group),
    });
  }

  return { accepted, parsedEntries, rejectedNonUnicom };
}

function parseAttrs(line) {
  const attrs = {};
  for (const match of line.matchAll(/([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1].toLowerCase()] = match[2];
  }
  return attrs;
}

function parseSecondary(text) {
  const accepted = [];
  let pending = null;
  let parsedEntries = 0;
  let rejectedNonUnicom = 0;
  let index = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTINF:/i.test(line)) {
      const comma = line.indexOf(',');
      const attrsPart = comma >= 0 ? line.slice(0, comma) : line;
      pending = {
        attrs: parseAttrs(attrsPart),
        displayName: comma >= 0 ? line.slice(comma + 1).trim() : '',
      };
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!pending || !/^https?:\/\//i.test(line)) {
      pending = null;
      continue;
    }

    parsedEntries += 1;
    const attrs = pending.attrs;
    const displayName = pending.displayName;
    pending = null;

    if (!isUnicomIptvUrl(line)) {
      rejectedNonUnicom += 1;
      continue;
    }

    const name = canonicalSecondaryName({
      tvgName: attrs['tvg-name'],
      tvgId: attrs['tvg-id'],
      displayName,
    });
    if (!name) continue;
    const sourceGroup = attrs['group-title'] || '其他';
    accepted.push({
      name,
      url: line,
      source: 'lu791758-hub',
      sourcePriority: 1,
      index: index++,
      groupCandidate: mapRegularGroup(sourceGroup),
      quality: qualityFromEntry(line, displayName, sourceGroup),
    });
  }

  return { accepted, parsedEntries, rejectedNonUnicom };
}

const AUTH_QUERY_PARAMS = new Set([
  'accountinfo', 'tenantid', 'guardenctype', 'rrsip', 'zoneoffset', 'servicetype',
  'icpid', 'limitflux', 'limitdur', 'sign', 't',
]);

function resourceKey(value) {
  try {
    const url = new URL(value);
    const kept = [];
    for (const [key, val] of url.searchParams.entries()) {
      if (AUTH_QUERY_PARAMS.has(key.toLowerCase())) continue;
      kept.push([key.toLowerCase(), val]);
    }
    kept.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
    const query = kept.map(([key, val]) => `${key}=${val}`).join('&');
    return `${url.hostname.toLowerCase()}:${url.port || '80'}${url.pathname}${query ? `?${query}` : ''}`;
  } catch {
    return value;
  }
}

// Only the tested-broken CCTV4K PLTV resource is blocked. Other CCTV4K
// resources may be added after playback verification.
function isBrokenCctv4KResource(url) {
  return /\/PLTV\/88888973\/224\/3221226217\//.test(String(url || ''));
}

const primary = parsePrimary(readText(input));
const secondary = parseSecondary(readText(secondaryInput));
const supplement = args.supplement ? JSON.parse(readText(args.supplement)) : null;
const supplementAccepted = [];
const unverifiedAccepted = [];
const supplementReport = { addedChannels: [], addedAlternateLines: [], quarantinedChannels: [], acceptedEntries: 0, rejectedEntries: 0, skippedExistingEntries: 0, excludedUpstreamUnverifiedEntries: 0 };
// An unverified supplement resource stays quarantined even if an upstream
// later publishes the same resource (auth query parameters may differ).
const unverifiedResourceKeys = new Set();
if (supplement) {
  if (supplement.schemaVersion !== 1 || !Array.isArray(supplement.unicast) || !Array.isArray(supplement.multicast)) {
    throw new Error('Invalid Guangdong Unicom supplement schema');
  }
  for (const item of supplement.unicast) {
    if (item.playbackStatus !== 'verified' && isUnicomIptvUrl(item.url)) {
      unverifiedResourceKeys.add(resourceKey(item.url));
    }
  }
  supplementReport.excludedUpstreamUnverifiedEntries = [...primary.accepted, ...secondary.accepted]
    .filter(entry => unverifiedResourceKeys.has(resourceKey(entry.url))).length;
  const existingNames = new Set([...primary.accepted, ...secondary.accepted]
    .filter(entry => !isBrokenCctv4KResource(entry.url) && !unverifiedResourceKeys.has(resourceKey(entry.url)))
    .map(entry => entry.name));
  for (const item of supplement.unicast) {
    if (!item.name || /[\r\n"]/.test(item.name) || !isUnicomIptvUrl(item.url)) {
      supplementReport.rejectedEntries += 1;
      continue;
    }
    if (isBrokenCctv4KResource(item.url)) {
      supplementReport.skippedExistingEntries += 1;
      continue;
    }
    const existingChannel = existingNames.has(item.name);
    if (existingChannel && item.verifiedAlternate !== true) {
      supplementReport.skippedExistingEntries += 1;
      continue;
    }
    if (item.playbackStatus !== 'verified') {
      unverifiedAccepted.push({ name: item.name, url: item.url, group: '未验证候选' });
      if (!supplementReport.quarantinedChannels.includes(item.name)) supplementReport.quarantinedChannels.push(item.name);
      continue;
    }
    supplementAccepted.push({ name: item.name, url: item.url, source: 'user-playback-verified', sourcePriority: 2,
      index: supplementAccepted.length, groupCandidate: inferGroup(item.name),
      quality: qualityFromEntry(item.url, item.name, item.verifiedQualityHint === '4k' ? '4K' : ''),
      verifiedAlternate: existingChannel && item.verifiedAlternate === true });
    if (existingChannel) supplementReport.addedAlternateLines.push(item.name);
    else if (!supplementReport.addedChannels.includes(item.name)) supplementReport.addedChannels.push(item.name);
  }
  supplementReport.acceptedEntries = supplementAccepted.length;
  supplementReport.provenance = supplement.provenance || [];
  supplementReport.reachability = 'not-verified';
  supplementReport.note = 'Only attachments explicitly marked playbackStatus=verified enter the main playlists. Unverified legacy URLs remain in gd-unicom-unverified.m3u. Address whitelisting and workflow success do not establish playback or token validity. Unknown fmt codes are not promoted to 1080.';
  supplementReport.playbackIssues = supplement.playbackIssues || [];
}
// Keep the confirmed broken PLTV resource out of both regular and 4K groups.
// Channel names remain eligible for separately verified replacement sources.
function isExcludedCctv4K(entry) {
  return isBrokenCctv4KResource(entry.url);
}

const combinedCandidates = [...primary.accepted, ...secondary.accepted, ...supplementAccepted];
const excludedCctv4KLines = combinedCandidates.filter(isExcludedCctv4K).length;
const combined = combinedCandidates
  .filter(entry => !isExcludedCctv4K(entry) && !unverifiedResourceKeys.has(resourceKey(entry.url)))
  .map((entry, index) => ({ ...entry, globalIndex: index }));

if (combined.length < 20) {
  throw new Error(`Merged Guangdong Unicom list looks incomplete: ${combined.length} accepted IPTV entries`);
}

const groupByChannel = new Map();
for (const entry of primary.accepted) {
  if (entry.groupCandidate && !groupByChannel.has(entry.name)) groupByChannel.set(entry.name, entry.groupCandidate);
}
for (const entry of secondary.accepted) {
  if (entry.groupCandidate && !groupByChannel.has(entry.name)) groupByChannel.set(entry.name, entry.groupCandidate);
}

const qualityEvidence = new Map();
for (const entry of combined) {
  const key = resourceKey(entry.url);
  qualityEvidence.set(key, betterQuality(qualityEvidence.get(key) || 'normal', entry.quality));
}
for (const entry of combined) {
  entry.quality = betterQuality(entry.quality, qualityEvidence.get(resourceKey(entry.url)) || 'normal');
  entry.group = normalizeRegularGroup(entry.name, groupByChannel.get(entry.name) || entry.groupCandidate);
}

const deduped = [];
const dedupeMap = new Map();
for (const entry of combined) {
  const key = `${entry.name}\u0000${resourceKey(entry.url)}`;
  const existingIndex = dedupeMap.get(key);
  if (existingIndex === undefined) {
    dedupeMap.set(key, deduped.length);
    deduped.push(entry);
    continue;
  }
  const existing = deduped[existingIndex];
  existing.quality = betterQuality(existing.quality, entry.quality);
  if (entry.sourcePriority < existing.sourcePriority) deduped[existingIndex] = { ...entry, quality: existing.quality };
}

const channelOrder = new Map();
for (const entry of deduped) {
  if (!channelOrder.has(entry.name)) channelOrder.set(entry.name, channelOrder.size);
}

const buckets = new Map();
for (const entry of deduped) {
  if (!buckets.has(entry.name)) buckets.set(entry.name, []);
  buckets.get(entry.name).push(entry);
}
let standardDefinitionLinesRemoved = 0;
let standardDefinitionOnlyFallbackChannels = 0;
for (const [name, items] of buckets) {
  items.sort((a, b) =>
    QUALITY_SCORE[b.quality] - QUALITY_SCORE[a.quality]
    || a.sourcePriority - b.sourcePriority
    || a.globalIndex - b.globalIndex
    || a.url.localeCompare(b.url)
  );

  const higherQuality = items.filter((item) => item.quality === 'hd' || item.quality === '4k');
  if (higherQuality.length > 0) {
    // Keep playback-verified alternatives whose codec/resolution has not been probed.
    // Explicitly identified SD alternatives still get removed when HD/4K is present.
    const verifiedUnknownAlternates = items.filter(item => item.verifiedAlternate && item.quality === 'normal');
    const selected = [...higherQuality, ...verifiedUnknownAlternates];
    standardDefinitionLinesRemoved += items.length - selected.length;
    buckets.set(name, selected);
  } else if (items.length > 1) {
    // Until their resolution is probed, keep playback-verified unknown-format
    // backups alongside the single best existing SD/normal fallback.
    // Known SD duplicates continue to collapse to a single entry.
    const verifiedUnknownAlternates = items.filter(item => item.verifiedAlternate && item.quality === 'normal');
    const bestExisting = items.find(item => !item.verifiedAlternate) || items[0];
    const selected = [bestExisting, ...verifiedUnknownAlternates.filter(item => item !== bestExisting)];
    standardDefinitionLinesRemoved += items.length - selected.length;
    standardDefinitionOnlyFallbackChannels += 1;
    buckets.set(name, selected);
  }
}

const defaultGroupOrder = ['央视', '卫视', '广东', '地方', 'IPTV特色', '少儿', '教育', '专业', '其他'];
const discoveredGroups = [];
for (const [name, items] of buckets) {
  const group = items[0]?.group || inferGroup(name);
  if (!defaultGroupOrder.includes(group) && !discoveredGroups.includes(group)) discoveredGroups.push(group);
}
const regularGroupOrder = [...defaultGroupOrder, ...discoveredGroups];
const groupRank = new Map(regularGroupOrder.map((group, index) => [group, index]));

const channelNames = [...buckets.keys()].sort((a, b) => {
  const aGroup = buckets.get(a)[0]?.group || inferGroup(a);
  const bGroup = buckets.get(b)[0]?.group || inferGroup(b);
  return (groupRank.get(aGroup) ?? 999) - (groupRank.get(bGroup) ?? 999)
    || channelOrder.get(a) - channelOrder.get(b);
});

const regularEntries = [];
const simpleRegular = [];
const fourKEntries = [];
const simpleFourK = [];
for (const name of channelNames) {
  const items = buckets.get(name);
  regularEntries.push(...items);
  simpleRegular.push(items[0]);
  const ultra = items.filter((item) => item.quality === '4k');
  if (!ultra.length) continue;
  const displayName = /4K$/i.test(name) ? name : `${name}4K`;
  const tvgId = /4K$/i.test(name) ? `${name}-4K分组` : displayName;
  const clones = ultra.map((item) => ({
    ...item,
    name: displayName,
    group: '4K超高清',
    tvgId,
    tvgName: name,
  }));
  fourKEntries.push(...clones);
  simpleFourK.push(clones[0]);
}

function render(items) {
  const out = [
    '#EXTM3U',
    '# Generated from merged Guangdong Unicom IPTV unicast sources',
    `# Primary upstream commit: ${upstreamSha}`,
    `# Secondary upstream commit: ${secondarySha}`,
  ];
  for (const item of items) {
    const tvgId = item.tvgId ? ` tvg-id="${esc(item.tvgId)}"` : '';
    const tvgName = item.tvgName || item.name;
    out.push(`#EXTINF:-1${tvgId} tvg-name="${esc(tvgName)}" group-title="${esc(item.group)}",${item.name}`);
    out.push(item.url);
  }
  return `${out.join('\n')}\n`;
}

fs.mkdirSync(outputDir, { recursive: true });
const primaryItems = [...fourKEntries, ...regularEntries];
const simpleItems = [...simpleFourK, ...simpleRegular];
fs.writeFileSync(path.join(outputDir, 'gd-unicom.m3u'), render(primaryItems));
fs.writeFileSync(path.join(outputDir, 'gd-unicom-simple.m3u'), render(simpleItems));
if (supplement) {
  fs.writeFileSync(path.join(outputDir, 'gd-unicom-unverified.m3u'), render(unverifiedAccepted)
    .replace('# Generated from merged Guangdong Unicom IPTV unicast sources', '# UNVERIFIED attachment candidates; NOT a verified playable playlist'));
}

const groups = { '4K超高清': simpleFourK.length };
for (const item of simpleRegular) groups[item.group] = (groups[item.group] || 0) + 1;

const report = {
  schemaVersion: 3,
  upstreams: [
    {
      repository: 'xisohi/CHINA-IPTV',
      file: 'Unicast/guangdong/unicom.txt',
      sha: upstreamSha,
      parsedEntries: primary.parsedEntries,
      acceptedEntries: primary.accepted.length,
      rejectedNonUnicom: primary.rejectedNonUnicom,
    },
    {
      repository: 'lu791758-hub/GDIPTV',
      file: 'tv.m3u',
      sha: secondarySha,
      parsedEntries: secondary.parsedEntries,
      acceptedEntries: secondary.accepted.length,
      rejectedNonUnicom: secondary.rejectedNonUnicom,
    },
  ],
  upstreamEntries: primary.accepted.length + secondary.accepted.length,
  filteredNonUnicom: primary.rejectedNonUnicom + secondary.rejectedNonUnicom,
  excludedCctv4KLines,
  deduplicatedEntries: combined.length - deduped.length,
  standardDefinitionLinesRemoved,
  standardDefinitionOnlyFallbackChannels,
  selectedChannels: buckets.size,
  selectedLines: regularEntries.length,
  alternateEntries: regularEntries.length - buckets.size,
  fourKChannels: simpleFourK.length,
  fourKLines: fourKEntries.length,
  renderedPrimaryEntries: primaryItems.length,
  groups,
  primaryPlaylistMode: 'merged-all-lines-plus-4k-group',
  simplePlaylistMode: 'best-line-per-channel-plus-4k-group',
  qualityOrder: ['4k', 'hd', 'sd', 'normal'],
  allowedIptvHosts: ['120.87.0.0/16', '112.89.121.23', '112.89.33.4', '112.89.33.6', '112.89.33.7', '112.89.33.8', '112.89.33.9', '112.89.35.70', '112.89.33.5', '112.89.121.21', '112.89.121.22', '112.89.121.24', '112.89.77.21', '112.89.77.22', '112.89.77.23', '112.89.77.24'],
  note: 'Only Guangdong Unicom PLTV unicast URLs are retained. For Guangdong Unicom PLTV, fmt=244 is treated as the 1080-class stream while fmt=504/744 are treated as lower-resolution variants. 720/lower lines are removed when 1080/4K alternatives exist; channels with only lower-resolution lines keep one fallback line. Stream reachability is network-dependent and is not tested by GitHub Actions.',
};
if (supplement) {
  report.supplement = supplementReport;
  report.totalInputEntries = combined.length;
  report.multicast = generateMulticast(supplement, outputDir, new Set(buckets.keys()));
}
fs.writeFileSync(path.join(outputDir, 'gd-unicom-report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
