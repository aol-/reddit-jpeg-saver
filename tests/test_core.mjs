import '../extension/core.js';

const core = globalThis.RedditJpegCore;
if (!core) {
  throw new Error('RedditJpegCore failed to register on globalThis');
}

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (!condition) {
    failed += 1;
    console.error(`FAIL: ${message}`);
  } else {
    passed += 1;
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    failed += 1;
    console.error(`FAIL: ${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  } else {
    passed += 1;
  }
}

function assertArrayEqual(actual, expected, message) {
  const same =
    Array.isArray(actual) &&
    Array.isArray(expected) &&
    actual.length === expected.length &&
    actual.every((v, i) => v === expected[i]);
  if (!same) {
    failed += 1;
    console.error(`FAIL: ${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  } else {
    passed += 1;
  }
}

// 1. /media?url= unwrapping
{
  const wrapped =
    'https://www.reddit.com/media?url=https%3A%2F%2Fi.redd.it%2F4if55th920nf1.jpg';
  assertEqual(
    core.unwrapRedditMediaUrl(wrapped),
    'https://i.redd.it/4if55th920nf1.jpg',
    'Unwraps single /media?url= redirect'
  );

  const nested =
    'https://old.reddit.com/media/?url=' +
    encodeURIComponent(
      'https://www.reddit.com/media?url=' +
        encodeURIComponent('https://preview.redd.it/abc123.png?width=640&auto=webp&s=sig')
    );
  assertEqual(
    core.unwrapRedditMediaUrl(nested),
    'https://preview.redd.it/abc123.png?width=640&auto=webp&s=sig',
    'Unwraps nested /media?url= up to 2 levels'
  );

  assertEqual(
    core.unwrapRedditMediaUrl('https://www.reddit.com/media?url=javascript:alert(1)'),
    'https://www.reddit.com/media?url=javascript:alert(1)',
    'Ignores non-http(s) inner URLs in /media?url='
  );
}

// 2. preview.redd.it -> i.redd.it candidate generation (both formats)
{
  const previewSimple =
    'https://preview.redd.it/4if55th920nf1.jpg?width=1080&crop=smart&auto=webp&s=deadbeef';
  const candidates = core.buildCandidateUrls({ srcUrl: previewSimple });
  assertArrayEqual(
    candidates,
    [
      'https://i.redd.it/4if55th920nf1.jpg',
      'https://i.redd.it/4if55th920nf1.jpeg',
      previewSimple,
    ],
    'Builds i.redd.it jpg/jpeg candidates + signed preview fallback for simple ID'
  );

  const previewV0 =
    'https://preview.redd.it/golden-hour-over-lake-v0-ajcdaqibih3i1.jpeg?width=960&format=pjpg&auto=webp&s=1234';
  const v0Candidates = core.buildCandidateUrls({ srcUrl: previewV0 });
  assertEqual(
    v0Candidates[0],
    'https://i.redd.it/ajcdaqibih3i1.jpeg',
    'Extracts media ID from -v0- slug preview URL first'
  );
  assertEqual(
    v0Candidates[1],
    'https://i.redd.it/ajcdaqibih3i1.jpg',
    'Includes .jpg alternate for .jpeg preview URL'
  );
  assert(
    v0Candidates.includes('https://i.redd.it/golden-hour-over-lake-v0-ajcdaqibih3i1.jpeg'),
    'Includes full basename i.redd.it fallback for -v0- URL'
  );
  assertEqual(
    v0Candidates[v0Candidates.length - 1],
    previewV0,
    'Keeps original signed preview.redd.it URL as final fallback'
  );

  const previewWebp =
    'https://preview.redd.it/coolcat99.webp?width=640&auto=webp&s=abcd';
  const webpCandidates = core.buildCandidateUrls({ srcUrl: previewWebp });
  assertArrayEqual(
    webpCandidates,
    [
      'https://i.redd.it/coolcat99.jpg',
      'https://i.redd.it/coolcat99.jpeg',
      'https://i.redd.it/coolcat99.png',
      'https://i.redd.it/coolcat99.webp',
      previewWebp,
    ],
    'Prioritizes jpg/jpeg/png before webp for .webp preview URL'
  );
}

// 3. media.redd.it/v1/ CDN master (?v=M) resolution & slug extraction
{
  const mediaV6 =
    'https://media.redd.it/v1/ryo-takemasa-autumn-in-the-water-mirror-2019_035EZ93D7qvzhBej9vAzWw.jpg?v=6';
  const info = core.extractRedditMediaInfo(mediaV6);
  assertEqual(info.isMediaReddit, true, 'Identifies media.redd.it host');
  assertEqual(info.mediaId, '035EZ93D7qvzhBej9vAzWw', 'Extracts 22-char media.redd.it media ID');
  assertEqual(
    info.titleSlug,
    'ryo-takemasa-autumn-in-the-water-mirror-2019',
    'Extracts title slug from media.redd.it/v1/<slug>_<id>'
  );

  const mediaCands = core.buildCandidateUrls({ srcUrl: mediaV6 });
  assertEqual(
    mediaCands[0],
    'https://media.redd.it/v1/ryo-takemasa-autumn-in-the-water-mirror-2019_035EZ93D7qvzhBej9vAzWw.jpg?v=M',
    'Prioritizes ?v=M master resolution on media.redd.it/v1/'
  );
  assertEqual(
    mediaCands[1],
    'https://media.redd.it/v1/035EZ93D7qvzhBej9vAzWw.jpg?v=M',
    'Includes bare media ID ?v=M candidate on media.redd.it/v1/'
  );
  assertEqual(
    mediaCands[mediaCands.length - 1],
    mediaV6,
    'Keeps original media.redd.it URL as fallback'
  );

  const mediaSlugFilename = core.buildDownloadFilename({
    title: '',
    srcUrl: mediaV6,
    pageUrl: mediaV6,
    isRedditPage: false,
  });
  assertEqual(
    mediaSlugFilename,
    'ryo takemasa autumn in the water mirror 2019.jpg',
    'Falls back to humanized media.redd.it title slug when DOM title absent'
  );

  const mediaTitleFilename = core.buildDownloadFilename({
    title: 'Ryo Takemasa - Autumn in the Water Mirror (2019)',
    srcUrl: mediaV6,
    pageUrl: 'https://www.reddit.com/user/example/upvoted/',
    isRedditPage: true,
  });
  assertEqual(
    mediaTitleFilename,
    'Ryo Takemasa - Autumn in the Water Mirror (2019).jpg',
    'Preserves exact Reddit post title for media.redd.it image'
  );
}

// 3b. external-preview.redd.it NOT rewritten to i.redd.it
{
  const extUrl =
    'https://external-preview.redd.it/SomeHash123.jpg?auto=webp&s=abcdef';
  const extCandidates = core.buildCandidateUrls({ srcUrl: extUrl });
  assertArrayEqual(
    extCandidates,
    [extUrl],
    'Does not rewrite external-preview.redd.it to i.redd.it'
  );
}

// 4. Gallery mismatched domOriginalUrl ignored vs matching single-post prioritized
{
  const galleryImg =
    'https://preview.redd.it/slide2id999.jpg?width=1080&auto=webp&s=xyz';
  const mismatchedDom = 'https://i.redd.it/slide1id111.jpg';
  const galleryCands = core.buildCandidateUrls({
    srcUrl: galleryImg,
    domOriginalUrl: mismatchedDom,
  });
  assert(
    !galleryCands.includes(mismatchedDom),
    'Ignores mismatched domOriginalUrl from a different gallery slide'
  );
  assertEqual(
    galleryCands[0],
    'https://i.redd.it/slide2id999.jpg',
    'Resolves gallery slide to its own i.redd.it media ID'
  );

  const matchingDom = 'https://i.redd.it/slide2id999.jpg?foo=bar';
  const singleCands = core.buildCandidateUrls({
    srcUrl: galleryImg,
    domOriginalUrl: matchingDom,
  });
  assertEqual(
    singleCands[0],
    'https://i.redd.it/slide2id999.jpg',
    'Prioritizes matching domOriginalUrl cleanly'
  );
}

// 5. Non-Reddit upgrades: Twitter/X pbs.twimg.com and Imgur .webp
{
  const twUrl = 'https://pbs.twimg.com/media/AbCdEfG?format=webp&name=medium';
  const twCands = core.buildCandidateUrls({ srcUrl: twUrl });
  assertEqual(
    twCands[0],
    'https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=orig',
    'Upgrades pbs.twimg.com URL to format=jpg&name=orig'
  );
  assertEqual(twCands[1], twUrl, 'Keeps original pbs.twimg.com URL as fallback');

  const imgurWebp = 'https://i.imgur.com/abc1234.webp';
  const imgurCands = core.buildCandidateUrls({ srcUrl: imgurWebp });
  assertArrayEqual(
    imgurCands,
    ['https://i.imgur.com/abc1234.jpg', imgurWebp],
    'Tries .jpg before .webp on i.imgur.com'
  );
}

// 6. Magic-byte detection
{
  assertEqual(
    core.detectImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])),
    'jpeg',
    'Detects JPEG magic bytes'
  );
  assertEqual(
    core.detectImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    'png',
    'Detects PNG magic bytes'
  );
  assertEqual(
    core.detectImageFormat(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
    ),
    'webp',
    'Detects WebP RIFF....WEBP magic bytes'
  );
  assertEqual(
    core.detectImageFormat(new TextEncoder().encode('GIF89a\x01\x00')),
    'gif',
    'Detects GIF89a magic bytes'
  );
  assertEqual(
    core.detectImageFormat(
      new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
    ),
    'avif',
    'Detects AVIF ftypavif magic bytes'
  );
  assertEqual(
    core.detectImageFormat(new TextEncoder().encode('<!DOCTYPE html><html>...</html>')),
    'unknown',
    'Rejects HTML interstitials as unknown format'
  );
  assertEqual(core.detectImageFormat(new Uint8Array([])), 'unknown', 'Rejects empty buffer');
}

// 7. Reddit permalink parsing & title cleaning
{
  const perm = core.parseRedditPermalink(
    'https://old.reddit.com/r/EarthPorn/comments/1abc23/mount_rainier_at_dawn_oc/?utm_source=share'
  );
  assert(perm !== null, 'Parses Reddit permalink URL');
  assertEqual(perm.subreddit, 'EarthPorn', 'Extracts subreddit from permalink');
  assertEqual(perm.postId, '1abc23', 'Extracts postId from permalink');
  assertEqual(perm.slug, 'mount_rainier_at_dawn_oc', 'Extracts slug from permalink');

  assertEqual(
    core.cleanRedditTitle('r/pics - Morning fog in San Francisco &amp; Golden Gate', 'img-alt'),
    'Morning fog in San Francisco & Golden Gate',
    'Strips r/sub prefix and decodes entities in img-alt'
  );
  assertEqual(
    core.cleanRedditTitle('Cool Vintage Synth : r/synthesizers', 'document-title'),
    'Cool Vintage Synth',
    'Strips : r/sub suffix from document.title'
  );
  assertEqual(
    core.cleanRedditTitle('Cool Vintage Synth : synthesizers - Reddit', 'document-title'),
    'Cool Vintage Synth',
    'Strips - Reddit and : sub from document.title'
  );
  assertEqual(core.cleanRedditTitle('Post image', 'img-alt'), '', 'Rejects generic Post image alt');
  assertEqual(core.cleanRedditTitle('Reddit - Dive into anything', 'document-title'), '', 'Rejects Reddit homepage title');
  assertEqual(core.cleanRedditTitle('r/pics', 'img-alt'), '', 'Rejects bare r/subreddit alt');
  assertEqual(core.humanizeSlug('golden_hour-at_the-coast'), 'golden hour at the coast', 'Humanizes permalink slug');
}

// 8. Filename sanitization & download filename builder
{
  const slashy = core.sanitizeFilename('2026/12/15: Look at this / thing | Part *1? <yes> "quoted"');
  assert(!slashy.includes('/') && !slashy.includes('\\'), 'Never leaves / or \\ in filename');
  assert(slashy.endsWith('.jpg'), 'Always ends with .jpg');
  assertEqual(
    slashy,
    "2026 - 12 - 15 - Look at this - thing - Part 1 yes 'quoted'.jpg",
    'Replaces illegal chars cleanly and preserves readable separators'
  );

  assertEqual(
    core.sanitizeFilename('...---my photo.png.webp...'),
    'my photo.jpg',
    'Strips leading/trailing dots/hyphens and double image extensions'
  );

  assertEqual(core.sanitizeFilename('CON'), 'CON_.jpg', 'Guards Windows reserved CON basename');
  assertEqual(core.sanitizeFilename('nul.jpg'), 'nul_.jpg', 'Guards Windows reserved nul basename');

  // UTF-8 multi-byte truncation (CJK + emoji) <= 200 bytes before .jpg
  const longEmoji = '📷'.repeat(80) + '日本語タイトル';
  const truncated = core.sanitizeFilename(longEmoji, { extension: '.jpg', maxBytes: 200 });
  const stemPart = truncated.slice(0, -4);
  const byteLen = new TextEncoder().encode(stemPart).length;
  assert(byteLen <= 200, `UTF-8 truncation keeps stem <= 200 bytes (got ${byteLen})`);
  const isWellFormed =
    typeof truncated.toWellFormed === 'function'
      ? truncated.toWellFormed() === truncated
      : !/(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/.test(truncated);
  assert(isWellFormed, 'UTF-8 truncation never leaves lone surrogates');

  // Reddit download filename with subreddit prefix uses [r_sub], never /
  const withSub = core.buildDownloadFilename({
    title: 'Sunset over Cascade Range',
    subreddit: 'EarthPorn',
    includeSubreddit: true,
    srcUrl: 'https://preview.redd.it/abc123.jpg?auto=webp&s=sig',
    pageUrl: 'https://www.reddit.com/r/EarthPorn/comments/1abc23/sunset/',
    isRedditPage: true,
  });
  assertEqual(
    withSub,
    '[r_EarthPorn] Sunset over Cascade Range.jpg',
    'Prefixes subreddit cleanly without path separator'
  );

  // Fallback to -v0- slug when DOM/API title unavailable
  const slugFallback = core.buildDownloadFilename({
    title: '',
    srcUrl: 'https://preview.redd.it/vintage-analog-camera-v0-98765abcde.png?auto=webp&s=sig',
    pageUrl: 'https://www.reddit.com/media?url=https%3A%2F%2Fpreview.redd.it%2Fvintage-analog-camera-v0-98765abcde.png',
    isRedditPage: true,
  });
  assertEqual(
    slugFallback,
    'vintage analog camera.jpg',
    'Falls back to -v0- slug when title unavailable'
  );

  // Non-Reddit site uses URL stem
  const nonReddit = core.buildDownloadFilename({
    title: '',
    srcUrl: 'https://example.com/assets/mountain_lake_photo.webp?size=large',
    pageUrl: 'https://example.com/gallery',
    isRedditPage: false,
  });
  assertEqual(
    nonReddit,
    'mountain_lake_photo.jpg',
    'Uses URL filename stem on non-Reddit pages'
  );
}

// 9. Artsy master CloudFront recovery, srcset parsing, proxy unwrapping & artwork naming
{
  const artsyProxy =
    'https://d7hftxdivxxvm.cloudfront.net?height=800&quality=80&resize_to=fit&src=https%3A%2F%2Fd32dm0rphc51dk.cloudfront.net%2FujkaAywK8SwQUD4WAg2Lrg%2Flarge.jpg&width=800';
  const artsyInfo = core.extractArtsyImageInfo(artsyProxy);
  assert(artsyInfo !== null && artsyInfo.isArtsy, 'Detects Artsy Gemini proxy URL');
  assertEqual(artsyInfo.imageId, 'ujkaAywK8SwQUD4WAg2Lrg', 'Extracts Artsy CloudFront imageId');

  const artsyCands = core.buildCandidateUrls({ srcUrl: artsyProxy });
  assertEqual(
    artsyCands[0],
    'https://d32dm0rphc51dk.cloudfront.net/ujkaAywK8SwQUD4WAg2Lrg/normalized.jpg',
    'Upgrades Artsy proxy URL to master normalized.jpg first'
  );
  assertEqual(
    artsyCands[1],
    'https://d32dm0rphc51dk.cloudfront.net/ujkaAywK8SwQUD4WAg2Lrg/larger.jpg',
    'Includes larger.jpg as Artsy second candidate'
  );
  assertEqual(
    artsyCands[2],
    'https://d32dm0rphc51dk.cloudfront.net/ujkaAywK8SwQUD4WAg2Lrg/large.jpg',
    'Includes large.jpg as Artsy third candidate'
  );
  assertEqual(
    artsyCands[artsyCands.length - 1],
    artsyProxy,
    'Keeps original Artsy proxy URL as fallback'
  );

  const artsyDirect = 'https://d32dm0rphc51dk.cloudfront.net/OS1wdHd6B9g_JMSH-iL5og/medium.jpg';
  const artsyDirectCands = core.buildCandidateUrls({ srcUrl: artsyDirect });
  assertEqual(
    artsyDirectCands[0],
    'https://d32dm0rphc51dk.cloudfront.net/OS1wdHd6B9g_JMSH-iL5og/normalized.jpg',
    'Upgrades direct Artsy medium.jpg to normalized.jpg'
  );

  // srcset parsing including URLs with commas (Cloudflare /cdn-cgi/image/)
  const commaSrcset =
    '/cdn-cgi/image/width=800,quality=85,format=auto/https://cdn.gallery.org/work.jpg 800w, /cdn-cgi/image/width=2400,quality=90,format=auto/https://cdn.gallery.org/work.jpg 2400w';
  assertEqual(
    core.pickBestSrcsetUrl(commaSrcset, 'https://gallery.org/show'),
    'https://gallery.org/cdn-cgi/image/width=2400,quality=90,format=auto/https://cdn.gallery.org/work.jpg',
    'Parses srcset with commas inside Cloudflare proxy URLs and picks highest width'
  );

  const densitySrcset =
    'https://example.com/a.jpg 1x, https://example.com/b.jpg 2x';
  assertEqual(
    core.pickBestSrcsetUrl(densitySrcset),
    'https://example.com/b.jpg',
    'Picks 2x density descriptor over 1x in srcset'
  );

  // Next.js /_next/image and Cloudflare /cdn-cgi/image unwrapping
  const nextProxy =
    'https://museum.example.com/_next/image?url=%2Fuploads%2Fpainting.jpg&w=1080&q=75';
  const nextCands = core.buildCandidateUrls({
    srcUrl: nextProxy,
    pageUrl: 'https://museum.example.com/works/1',
  });
  assertEqual(
    nextCands[0],
    'https://museum.example.com/uploads/painting.jpg',
    'Unwraps Next.js /_next/image proxy to original image URL'
  );

  const cfProxy =
    'https://gallery.org/cdn-cgi/image/width=800,quality=80,format=webp/https://cdn.gallery.org/master.jpg';
  const cfCands = core.buildCandidateUrls({ srcUrl: cfProxy });
  assertEqual(
    cfCands[0],
    'https://cdn.gallery.org/master.jpg',
    'Unwraps Cloudflare /cdn-cgi/image proxy to original source URL'
  );

  // Artsy title cleaning & generic CDN stem rejection
  assertEqual(
    core.cleanArtsyTitle('Alex Sher | Gasp (2024) | Available for Sale | Artsy'),
    'Alex Sher - Gasp (2024)',
    'Cleans Artsy document title into Artist - Title (Year)'
  );
  assertEqual(
    core.extractUrlFilenameStem('https://d32dm0rphc51dk.cloudfront.net/abc/normalized.jpg'),
    '',
    'Treats generic CDN stem normalized.jpg as empty so artwork title is used'
  );
  assertEqual(
    core.buildDownloadFilename({
      title: 'Alex Sher - Gasp (2024)',
      srcUrl: artsyProxy,
      pageUrl: 'https://www.artsy.net/artwork/alex-sher-gasp',
      isRedditPage: false,
      preferTitle: true,
    }),
    'Alex Sher - Gasp (2024).jpg',
    'Names Artsy artwork using Artist - Title (Year).jpg'
  );

  // Artsy DeepZoom dztiles tile -> normalized.jpg
  const dzTile =
    'https://d32dm0rphc51dk.cloudfront.net/ujkaAywK8SwQUD4WAg2Lrg/dztiles/11/1_2.jpg';
  const dzCands = core.buildCandidateUrls({ srcUrl: dzTile });
  assertEqual(
    dzCands[0],
    'https://d32dm0rphc51dk.cloudfront.net/ujkaAywK8SwQUD4WAg2Lrg/normalized.jpg',
    'Upgrades Artsy DeepZoom dztiles URL to master normalized.jpg'
  );

  // IIIF Image API tile & info.json -> /full/max/0/default.jpg & /full/full/0/default.jpg
  const iiifTile =
    'https://iiif.museum.org/iiif/2/abc123/0,0,512,512/512,/0/default.jpg';
  const iiifCands = core.buildCandidateUrls({ srcUrl: iiifTile });
  assertEqual(
    iiifCands[0],
    'https://iiif.museum.org/iiif/2/abc123/full/max/0/default.jpg',
    'Upgrades IIIF tile URL to /full/max/0/default.jpg first'
  );
  assertEqual(
    iiifCands[1],
    'https://iiif.museum.org/iiif/2/abc123/full/full/0/default.jpg',
    'Includes IIIF v2 /full/full/0/default.jpg fallback'
  );

  // data:image/ accepted, javascript: rejected
  const dataImg = 'data:image/jpeg;base64,/9j/4AAQ';
  assertArrayEqual(
    core.buildCandidateUrls({ srcUrl: dataImg }),
    [dataImg],
    'Allows data:image/ candidate URLs for untainted canvas downloads'
  );
  assertArrayEqual(
    core.buildCandidateUrls({ srcUrl: 'javascript:alert(1)' }),
    [],
    'Rejects javascript: URIs in buildCandidateUrls'
  );
}

// 10. Short video detection, packaged-media-json, v.redd.it, Imgur .gifv & .mp4 naming
{
  // Binary video magic-byte sniffing
  assertEqual(
    core.detectVideoFormat(
      new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
    ),
    'mp4',
    'Detects MP4 ftypisom magic bytes'
  );
  assertEqual(
    core.detectVideoFormat(
      new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20])
    ),
    'mp4',
    'Detects QuickTime ftypqt magic bytes as mp4'
  );
  assertEqual(
    core.detectVideoFormat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])),
    'webm',
    'Detects WebM/Matroska EBML header'
  );
  assertEqual(
    core.detectVideoFormat(
      new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
    ),
    'unknown',
    'Rejects AVIF ftypavif as non-video in detectVideoFormat'
  );
  assertEqual(
    core.detectVideoFormat(new TextEncoder().encode('<!DOCTYPE html>')),
    'unknown',
    'Rejects HTML in detectVideoFormat'
  );

  // Shreddit packaged-media-json parsing (highest resolution first + HTML-entity decoding)
  const rawPackaged =
    '{&quot;playbackMp4s&quot;:{&quot;permutations&quot;:[' +
    '{&quot;source&quot;:{&quot;url&quot;:&quot;https://packaged-media.redd.it/vid480.mp4?s=1&quot;,&quot;dimensions&quot;:{&quot;width&quot;:480,&quot;height&quot;:854}}},' +
    '{&quot;source&quot;:{&quot;url&quot;:&quot;https://packaged-media.redd.it/vid1080.mp4?s=2&quot;,&quot;dimensions&quot;:{&quot;width&quot;:1080,&quot;height&quot;:1920}}},' +
    '{&quot;source&quot;:{&quot;url&quot;:&quot;https://packaged-media.redd.it/vid720.mp4?s=3&quot;,&quot;dimensions&quot;:{&quot;width&quot;:720,&quot;height&quot;:1280}}}' +
    ']}}';
  const pmUrls = core.parsePackagedMediaJson(rawPackaged);
  assertArrayEqual(
    pmUrls,
    [
      'https://packaged-media.redd.it/vid1080.mp4?s=2',
      'https://packaged-media.redd.it/vid720.mp4?s=3',
      'https://packaged-media.redd.it/vid480.mp4?s=1',
    ],
    'Parses HTML-entity-encoded packaged-media-json and sorts highest resolution first'
  );

  // v.redd.it ID extraction & video-only DASH track detection
  assertEqual(
    core.extractVRedditId('https://v.redd.it/abc123xyz9/HLSPlaylist.m3u8?a=1'),
    'abc123xyz9',
    'Extracts v.redd.it video ID from HLSPlaylist URL'
  );
  assertEqual(
    core.extractVRedditId('https://v.redd.it/abc123xyz9'),
    'abc123xyz9',
    'Extracts v.redd.it video ID from bare v.redd.it URL'
  );
  assertEqual(
    core.isVRedditDashVideoOnlyUrl('https://v.redd.it/abc123xyz9/DASH_720.mp4'),
    true,
    'Flags v.redd.it DASH_720.mp4 as video-only track'
  );
  assertEqual(
    core.isVRedditDashVideoOnlyUrl('https://packaged-media.redd.it/abc123xyz9/video.mp4'),
    false,
    'Does not flag pre-muxed packaged-media.redd.it MP4 as video-only DASH track'
  );

  // extractVideoCandidates: blob: ignored as direct, DASH_720.mp4 routed to vRedditId muxer
  const dashCands = core.extractVideoCandidates({
    videoSrc: 'blob:https://www.reddit.com/1234-5678',
    playerSrc: 'https://v.redd.it/vid987654/HLSPlaylist.m3u8',
    postContentUrl: 'https://v.redd.it/vid987654/DASH_720.mp4',
    pageUrl: 'https://www.reddit.com/r/videos/comments/xyz123/funny_cat/',
  });
  assertArrayEqual(
    dashCands.directUrls,
    [],
    'Excludes blob: and silent v.redd.it DASH_720.mp4 from directUrls'
  );
  assertEqual(dashCands.vRedditId, 'vid987654', 'Extracts vRedditId for lossless audio+video muxing');
  assertEqual(
    dashCands.streamUrl,
    'https://v.redd.it/vid987654/HLSPlaylist.m3u8',
    'Preserves HLS streamUrl as fallback'
  );
  assertEqual(dashCands.hasVideoSource, true, 'Marks v.redd.it video candidates as downloadable');

  // Imgur .gifv -> direct .mp4 rewrite (never pushes .gifv HTML wrapper to directUrls)
  const imgurCands = core.extractVideoCandidates({
    linkUrl: 'https://i.imgur.com/AbCd123.gifv',
    pageUrl: 'https://www.reddit.com/r/gifs/comments/1a2b3c/cool_loop/',
  });
  assertArrayEqual(
    imgurCands.directUrls,
    ['https://i.imgur.com/AbCd123.mp4'],
    'Rewrites Imgur .gifv to direct i.imgur.com MP4 without keeping .gifv HTML page'
  );

  // Reddit MP4-transcoded animated GIF
  const redditGifMp4 = core.extractVideoCandidates({
    videoSrc: 'https://preview.redd.it/coolgif123.gif?format=mp4&s=deadbeef',
    pageUrl: 'https://www.reddit.com/r/gifs/comments/1a2b3c/cool_loop/',
  });
  assertArrayEqual(
    redditGifMp4.directUrls,
    ['https://preview.redd.it/coolgif123.gif?format=mp4&s=deadbeef'],
    'Accepts preview.redd.it .gif?format=mp4 as direct video URL'
  );

  // Short video page URL matching
  assertEqual(core.isShortVideoPageUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ'), true, 'Matches YouTube Shorts URL');
  assertEqual(core.isShortVideoPageUrl('https://www.instagram.com/reel/C8AbCdEf123/'), true, 'Matches Instagram Reel URL');
  assertEqual(core.isShortVideoPageUrl('https://www.tiktok.com/@creator/video/7123456789012345678'), true, 'Matches TikTok clip URL');
  assertEqual(core.isShortVideoPageUrl('https://www.redgifs.com/watch/coolclip'), true, 'Matches Redgifs watch URL');
  assertEqual(core.isShortVideoPageUrl('https://player.vimeo.com/video/123456789'), true, 'Matches Vimeo embed URL');
  assertEqual(core.isShortVideoPageUrl('https://x.com/user/status/1234567890'), false, 'Does not auto-treat generic X post as video without <video>');
  assertEqual(core.isShortVideoPageUrl('https://www.artsy.net/artwork/alex-sher-gasp'), false, 'Does not match static Artsy artwork page as short video');

  // General page title cleanup
  assertEqual(
    core.cleanGeneralPageTitle('(3) Tiny Kitten Jump - YouTube'),
    'Tiny Kitten Jump',
    'Strips unread count prefix and - YouTube suffix'
  );
  assertEqual(
    core.cleanGeneralPageTitle('Street Drummer Solo | TikTok'),
    'Street Drummer Solo',
    'Strips | TikTok suffix'
  );

  // Video filename building (.mp4, strips double extensions, ignores HLSPlaylist/DASH_720 stems)
  assertEqual(
    core.buildDownloadFilename({
      title: 'Cat jumping onto fridge.mp4',
      subreddit: 'StartledCats',
      includeSubreddit: true,
      srcUrl: 'https://v.redd.it/vid987654/HLSPlaylist.m3u8',
      pageUrl: 'https://www.reddit.com/r/StartledCats/comments/abc123/cat_jumping/',
      isRedditPage: true,
      extension: '.mp4',
      mediaKind: 'video',
    }),
    '[r_StartledCats] Cat jumping onto fridge.mp4',
    'Builds clean .mp4 filename without .mp4.mp4 duplication'
  );
  assertEqual(
    core.buildDownloadFilename({
      title: '(1) Cozy Rainy Alleyway - YouTube',
      srcUrl: 'blob:https://www.youtube.com/12345',
      pageUrl: 'https://www.youtube.com/shorts/abc12345678',
      isRedditPage: false,
      extension: '.mp4',
      mediaKind: 'video',
    }),
    'Cozy Rainy Alleyway.mp4',
    'Builds clean YouTube Shorts .mp4 filename from page title'
  );
  assertEqual(
    core.extractUrlFilenameStem('https://v.redd.it/abc123/DASH_720.mp4'),
    '',
    'Treats generic DASH_720 video track stem as empty'
  );
  assertEqual(
    core.extractUrlFilenameStem('https://v.redd.it/abc123/HLSPlaylist.m3u8'),
    '',
    'Treats generic HLSPlaylist stem as empty'
  );
}

// 11. v1.4.0 gallery, GIFV <source> / _d suffix, legacy DASH, and HTML-entity URL edge cases
{
  // Reddit /gallery/<postId> permalink parsing
  const galPerm = core.parseRedditPermalink('https://www.reddit.com/gallery/1xyz999');
  assert(galPerm !== null, 'Parses /gallery/<postId> URL');
  assertEqual(galPerm.postId, '1xyz999', 'Extracts postId from /gallery/ permalink');
  assertEqual(galPerm.isGallery, true, 'Flags /gallery/ permalink with isGallery=true');

  // Gallery slide numbering in buildDownloadFilename
  const galSlide = core.buildDownloadFilename({
    title: 'Autumn Botanical Prints',
    subreddit: 'BotanicalIllustration',
    includeSubreddit: true,
    srcUrl: 'https://i.redd.it/slide2abc.jpg',
    pageUrl: 'https://www.reddit.com/gallery/1xyz999',
    isRedditPage: true,
    galleryIndex: 2,
    galleryTotal: 5,
  });
  assertEqual(
    galSlide,
    '[r_BotanicalIllustration] Autumn Botanical Prints (2 of 5).jpg',
    'Numbers gallery slides deterministically with (N of M)'
  );

  // Imgur www.imgur.com & _d mobile suffix rewrite inside <source> sourceUrls
  assertEqual(
    core.rewriteImgurVideoUrl('https://www.imgur.com/AbCd123_d.gifv?maxwidth=760'),
    'https://i.imgur.com/AbCd123.mp4',
    'Rewrites www.imgur.com _d.gifv to full-res i.imgur.com .mp4'
  );
  const srcTagGifv = core.extractVideoCandidates({
    sourceUrls: ['https://i.imgur.com/XyZ9876.gifv'],
    pageUrl: 'https://www.reddit.com/r/gifs/comments/1a2b3c/loop/',
  });
  assertArrayEqual(
    srcTagGifv.directUrls,
    ['https://i.imgur.com/XyZ9876.mp4'],
    'Rewrites Imgur .gifv inside sourceUrls to direct .mp4'
  );

  // Legacy extensionless v.redd.it DASH video-only track rejected from directUrls
  assertEqual(
    core.isVRedditDashVideoOnlyUrl('https://v.redd.it/abc123xyz/DASH_2_4_M'),
    true,
    'Flags legacy extensionless v.redd.it DASH_2_4_M track as video-only'
  );
  const legacyDash = core.extractVideoCandidates({
    postContentUrl: 'https://v.redd.it/abc123xyz/DASH_2_4_M',
    pageUrl: 'https://www.reddit.com/r/videos/comments/1a2b3c/old_clip/',
  });
  assertArrayEqual(legacyDash.directUrls, [], 'Excludes legacy extensionless DASH_2_4_M from directUrls');
  assertEqual(legacyDash.vRedditId, 'abc123xyz', 'Still extracts vRedditId from legacy DASH_2_4_M URL');

  // HTML-entity-encoded &amp; inside preview.redd.it .gif?format=mp4 URL
  const ampGif = core.extractVideoCandidates({
    videoSrc: 'https://preview.redd.it/anim999.gif?format=mp4&amp;s=deadbeef',
    pageUrl: 'https://www.reddit.com/r/gifs/comments/1a2b3c/test/',
  });
  assertArrayEqual(
    ampGif.directUrls,
    ['https://preview.redd.it/anim999.gif?format=mp4&s=deadbeef'],
    'Decodes &amp; in preview.redd.it .gif?format=mp4 URLs'
  );

  // HEIF/HEVC ftyp brands rejected as non-video
  assertEqual(
    core.detectVideoFormat(
      new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x73, 0x66, 0x31])
    ),
    'unknown',
    'Rejects HEIF image sequence brand msf1 in detectVideoFormat'
  );

  // Vimeo direct page & Streamable /o/ short links
  assertEqual(core.isShortVideoPageUrl('https://vimeo.com/123456789'), true, 'Matches vimeo.com/<id> video URL');
  assertEqual(core.isShortVideoPageUrl('https://streamable.com/o/abcd12'), true, 'Matches streamable.com/o/<id> URL');

  // Cycle 2 regressions: malformed URLs and non-Reddit /gallery/ URLs must return null cleanly
  assertEqual(core.extractArtsyImageInfo('not-a-url'), null, 'extractArtsyImageInfo returns null on malformed URL');
  assertEqual(
    core.extractArtsyImageInfo('https://example.com/gallery/xyz999'),
    null,
    'extractArtsyImageInfo ignores non-Artsy /gallery/ URLs'
  );
  assertEqual(
    core.extractArtsyImageInfo('https://d7hftxdivxxvm.cloudfront.net/?src=not-a-url'),
    null,
    'extractArtsyImageInfo returns null when inner src param is malformed'
  );
  assertEqual(
    core.parseRedditPermalink('not-a-url'),
    null,
    'parseRedditPermalink returns null cleanly on malformed URL'
  );
  assertEqual(
    core.parseRedditPermalink('https://example.com/gallery/xyz999'),
    null,
    'parseRedditPermalink ignores non-Reddit /gallery/ URLs'
  );
}

console.log(`Core tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  Deno.exit(1);
}
