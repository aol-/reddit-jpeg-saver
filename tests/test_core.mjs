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

console.log(`Core tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  Deno.exit(1);
}
