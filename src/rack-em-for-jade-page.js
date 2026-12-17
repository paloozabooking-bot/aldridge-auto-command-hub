'use strict';

/**
 * Server-Rendered Event Entry, Donation & SEO Landing Page for:
 *   Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser
 * Route: https://aldridgeautosupply.com/rack-em-for-jade
 *
 * Strictly isolated from auto-parts product/checkout templates so Google
 * Merchant Center quality signals remain clean.
 * Actions: ONLY the two PayPal buttons (Entry $100 + Optional Separate Donation).
 * No ticket sales, RSVP, or registration forms.
 */

function renderRackEmForJadePage(baseUrl) {
  const canonicalBase = String(baseUrl || 'https://aldridgeautosupply.com').replace(/\/+$/, '');
  const canonicalUrl = `${canonicalBase}/rack-em-for-jade`;
  const flyerImageUrl = `${canonicalBase}/assets/rack-em-for-jade-flyer.jpg`;
  const ogImageUrl = `${canonicalBase}/assets/rack-em-for-jade-og.jpg`;
  const paypalEntryUrl = 'https://paypal.me/ChrisAldridge883/100';
  const paypalBaseUrl = 'https://paypal.me/ChrisAldridge883';
  const fbEventUrl = 'https://www.facebook.com/events/3533690623471571';

  const eventName = "Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser";
  const pageTitle = "Rack 'Em for Jade — 3rd Annual Humane Society Fundraiser | Jan 9, 2027, Lakewood WA";
  const footnote = '*All payouts and figures based on a full field of 48 players.';
  const metaDescription =
    "Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser — Sat, Jan 9, 2027 at The Penalty Box, 2510 84th St S #15, Lakewood, WA. Doors 11 AM, player meeting 11:45 AM, game on at noon. 48 players, $100 entry via PayPal, $3,300 prize pool ($1,000 to 1st, 12 paid)*, benefiting the Humane Society for Tacoma & Pierce County ($1,212 total at a full field*). Spectators are free. Plus a charity auction — every dollar to the Humane Society. #RackEmForJade";

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: eventName,
    alternateName: ["Rack 'Em for Jade", 'Rack Em for Jade', '3rd Annual Humane Society Fundraiser', '#RackEmForJade'],
    startDate: '2027-01-09T11:00:00-08:00',
    endDate: '2027-01-09T23:59:00-08:00',
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    url: canonicalUrl,
    image: [flyerImageUrl, ogImageUrl],
    description:
      "Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser on Saturday, January 9, 2027 at The Penalty Box in Lakewood, WA. Doors 11 AM, player meeting 11:45 AM, game on at noon. 48-player Modified 9-Ball tournament ($100 entry via PayPal, FargoRate 575 max, over $3,000 in prizes — $3,300 prize pool at a full field, $1,000 to the winner, 12 paid) benefiting the Humane Society for Tacoma & Pierce County ($20 per player plus any overrun = $1,012 from entries at a full field, $1,212 total with The Penalty Box's $200 donated greens fees). Day-of in-person side pots (100% to players), a charity auction (silent auction during play, live auction at the second intermission — donated items, services, and gift cards, every dollar to the Humane Society), and pet supply drive from Dec 21. Spectators are free. All payouts and figures based on a full field of 48 players.",
    location: {
      '@type': 'Place',
      name: 'The Penalty Box',
      address: {
        '@type': 'PostalAddress',
        streetAddress: '2510 84th St S #15',
        addressLocality: 'Lakewood',
        addressRegion: 'WA',
        postalCode: '98499',
        addressCountry: 'US'
      }
    },
    organizer: {
      '@type': 'Organization',
      name: 'Cloneapalooza Events & Entertainment',
      url: canonicalUrl
    },
    offers: {
      '@type': 'Offer',
      price: '100',
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
      url: paypalEntryUrl,
      validFrom: '2026-12-16T00:00:00-08:00'
    },
    sameAs: [fbEventUrl]
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${pageTitle}</title>
  <meta name="description" content="${metaDescription}" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
  <link rel="canonical" href="${canonicalUrl}" />

  <!-- Open Graph / Facebook / SMS Preview -->
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Rack 'Em for Jade" />
  <meta property="og:locale" content="en_US" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:title" content="${pageTitle}" />
  <meta property="og:description" content="${metaDescription}" />
  <meta property="og:image" content="${flyerImageUrl}" />
  <meta property="og:image:secure_url" content="${flyerImageUrl}" />
  <meta property="og:image:type" content="image/jpeg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="1500" />
  <meta property="og:image:alt" content="Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser main flyer — Sat, Jan 9, 2027 at The Penalty Box in Lakewood, WA" />

  <!-- Twitter / X Card -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${pageTitle}" />
  <meta name="twitter:description" content="Sat, Jan 9, 2027 • The Penalty Box, Lakewood, WA • $100 entry (48 players) • $3,300 prize pool* • $1,212 to Humane Society at a full field* • Spectators are free. #RackEmForJade" />
  <meta name="twitter:image" content="${ogImageUrl}" />
  <meta name="twitter:image:alt" content="Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser — Sat, Jan 9, 2027 at The Penalty Box, Lakewood, WA" />

  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>

  <style>
    :root {
      --bg: #070a10;
      --card: #0e1420;
      --card-alt: #131c2e;
      --border: rgba(251, 191, 36, 0.35);
      --gold: #fbbf24;
      --yellow: #fde047;
      --cyan: #00e5ff;
      --green: #22c55e;
      --green-bright: #4ade80;
      --red: #dc2626;
      --text: #f1f5f9;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: radial-gradient(circle at top, #131d32 0%, var(--bg) 58%);
      color: var(--text);
      line-height: 1.55;
    }
    a { color: var(--cyan); }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 1.4rem 1rem 3.25rem; }

    .hero {
      background: linear-gradient(145deg, rgba(14, 20, 32, 0.97), rgba(8, 12, 20, 0.99));
      border: 2px solid var(--gold);
      border-radius: 18px;
      padding: 1.5rem;
      box-shadow: 0 20px 52px rgba(0, 0, 0, 0.6);
    }
    .hero-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(260px, 0.85fr);
      gap: 1.5rem;
      align-items: start;
    }
    @media (max-width: 820px) {
      .hero-grid { grid-template-columns: 1fr; }
      .hero { padding: 1.15rem; }
    }

    .badge-row { display: flex; flex-wrap: wrap; gap: 0.45rem; margin-bottom: 0.75rem; }
    .pill {
      display: inline-block;
      padding: 0.24rem 0.68rem;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 800;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      background: rgba(0, 229, 255, 0.12);
      border: 1px solid rgba(0, 229, 255, 0.48);
      color: var(--cyan);
    }
    .pill-green {
      background: rgba(34, 197, 94, 0.16);
      border-color: rgba(74, 222, 128, 0.6);
      color: var(--green-bright);
    }
    .pill-gold {
      background: rgba(251, 191, 36, 0.16);
      border-color: rgba(251, 191, 36, 0.65);
      color: var(--yellow);
    }

    h1 {
      margin: 0 0 0.6rem;
      font-size: clamp(1.75rem, 3.8vw, 2.65rem);
      line-height: 1.1;
      color: var(--yellow);
      letter-spacing: -0.01em;
    }
    .event-meta {
      margin: 0 0 0.85rem;
      font-size: 1.03rem;
      color: #e2e8f0;
    }
    .event-meta strong { color: #ffffff; }
    .schedule-bar {
      background: rgba(0, 229, 255, 0.1);
      border: 1px solid rgba(0, 229, 255, 0.42);
      border-radius: 10px;
      padding: 0.65rem 0.9rem;
      font-weight: 700;
      font-size: 0.95rem;
      color: #e0f9ff;
      margin-bottom: 1rem;
    }
    .spectators-banner {
      display: inline-block;
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(74, 222, 128, 0.55);
      color: #dcfce7;
      font-weight: 800;
      font-size: 0.95rem;
      padding: 0.42rem 0.85rem;
      border-radius: 8px;
      margin-bottom: 1.1rem;
    }

    /* Primary Entry Button + Optional Separate Donation Module */
    .action-panel {
      background: rgba(19, 28, 46, 0.92);
      border: 1px solid rgba(251, 191, 36, 0.5);
      border-radius: 14px;
      padding: 1.15rem;
    }
    .btn-entry {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      padding: 1rem 1.2rem;
      border-radius: 12px;
      background: linear-gradient(135deg, #fde047, #f59e0b);
      color: #070a10;
      font-weight: 900;
      font-size: 1.08rem;
      letter-spacing: 0.02em;
      text-decoration: none;
      text-align: center;
      box-shadow: 0 8px 24px rgba(245, 158, 11, 0.35);
      transition: transform 0.12s ease, filter 0.12s ease;
    }
    .btn-entry:hover { transform: translateY(-1px); filter: brightness(1.05); }
    .entry-note {
      margin: 0.55rem 0 0;
      font-size: 0.84rem;
      color: #cbd5e1;
      text-align: center;
    }

    .donation-box {
      margin-top: 1.05rem;
      padding-top: 1.05rem;
      border-top: 1px dashed rgba(148, 163, 184, 0.35);
    }
    .donation-label {
      display: block;
      font-weight: 800;
      font-size: 0.95rem;
      color: var(--green-bright);
      margin-bottom: 0.45rem;
    }
    .donation-select {
      width: 100%;
      padding: 0.78rem 0.9rem;
      border-radius: 10px;
      border: 2px solid rgba(74, 222, 128, 0.55);
      background: #09111d;
      color: #ffffff;
      font-size: 1rem;
      font-weight: 700;
      cursor: pointer;
    }
    .donation-select:focus { outline: 2px solid var(--cyan); outline-offset: 2px; }
    .donate-cta-wrap {
      display: none;
      margin-top: 0.75rem;
    }
    .donate-cta-wrap.is-visible { display: block; }
    .btn-donate {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      padding: 0.9rem 1.2rem;
      border-radius: 11px;
      background: linear-gradient(135deg, #22c55e, #15803d);
      color: #ffffff;
      font-weight: 900;
      font-size: 1.04rem;
      letter-spacing: 0.04em;
      text-decoration: none;
      text-align: center;
      box-shadow: 0 8px 22px rgba(34, 197, 94, 0.3);
      transition: transform 0.12s ease, filter 0.12s ease;
    }
    .btn-donate:hover { transform: translateY(-1px); filter: brightness(1.06); }
    .donate-helper {
      margin: 0.45rem 0 0;
      font-size: 0.82rem;
      color: #bbf7d0;
      text-align: center;
    }
    .separate-note {
      margin: 0.55rem 0 0;
      font-size: 0.8rem;
      color: var(--muted);
    }

    .flyer-card {
      border-radius: 14px;
      overflow: hidden;
      border: 2px solid rgba(251, 191, 36, 0.55);
      background: #05080d;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
    }
    .flyer-card img { display: block; width: 100%; height: auto; }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 1.1rem;
      margin-top: 1.25rem;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.2rem 1.3rem;
    }
    .card-green {
      border-color: rgba(74, 222, 128, 0.55);
      background: linear-gradient(180deg, rgba(6, 28, 18, 0.86), var(--card));
    }
    h2 {
      margin: 0 0 0.75rem;
      font-size: 1.18rem;
      color: var(--gold);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    h3 { margin: 0.9rem 0 0.45rem; font-size: 0.98rem; color: var(--cyan); }
    ul { margin: 0; padding-left: 1.15rem; }
    li { margin-bottom: 0.42rem; }

    .payout-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(108px, 1fr));
      gap: 0.5rem;
      margin: 0.6rem 0 0.85rem;
    }
    .pay-tile {
      background: var(--card-alt);
      border: 1px solid rgba(251, 191, 36, 0.35);
      border-radius: 10px;
      padding: 0.52rem;
      text-align: center;
    }
    .pay-tile.first { border-color: var(--yellow); background: rgba(250, 204, 21, 0.14); }
    .pay-tile .place { font-size: 0.74rem; color: var(--muted); text-transform: uppercase; font-weight: 700; }
    .pay-tile .amt { font-size: 1.1rem; font-weight: 800; color: var(--yellow); margin-top: 0.12rem; }

    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.46rem 0.5rem; border-bottom: 1px solid rgba(148, 163, 184, 0.2); vertical-align: top; }
    th { color: var(--cyan); font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.04em; }

    .callout {
      background: rgba(251, 191, 36, 0.1);
      border-left: 4px solid var(--gold);
      padding: 0.7rem 0.95rem;
      border-radius: 0 8px 8px 0;
      margin: 0.75rem 0;
      font-size: 0.92rem;
    }
    .footnote { font-size: 0.8rem; color: var(--muted); margin: 0.65rem 0 0; }
    footer {
      margin-top: 1.85rem;
      padding-top: 1rem;
      border-top: 1px solid rgba(148, 163, 184, 0.22);
      font-size: 0.84rem;
      color: var(--muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="hero">
      <div class="hero-grid">
        <div>
          <div class="badge-row">
            <span class="pill pill-gold">Over $3,000 in Prizes*</span>
            <span class="pill pill-green">Humane Society Benefit</span>
            <span class="pill">#RackEmForJade</span>
          </div>

          <h1>${eventName}</h1>

          <p class="event-meta">
            <strong>Saturday, January 9, 2027</strong> &bull; <strong>The Penalty Box</strong><br />
            2510 84th St S #15, Lakewood, WA 98499
          </p>

          <div class="schedule-bar">
            Doors 11:00 AM &bull; Player Meeting 11:45 AM &bull; Game On at Noon
          </div>

          <div class="spectators-banner">Spectators are free.</div>

          <div class="action-panel" aria-label="Tournament Entry and Optional Humane Society Donation">
            <a
              id="btn-tournament-entry"
              class="btn-entry"
              href="${paypalEntryUrl}"
              target="_blank"
              rel="noopener noreferrer"
            >ENTER THE TOURNAMENT — $100</a>
            <p class="entry-note">
              Exact $100 entry via PayPal (48 players max &bull; FargoRate 575 max). Text <strong>253-346-7093</strong> after paying to confirm your spot.
            </p>

            <div class="donation-box">
              <label class="donation-label" for="hs-donation-select">
                Add a donation for the Humane Society (optional)
              </label>
              <select id="hs-donation-select" class="donation-select" aria-label="Add a donation for the Humane Society (optional)">
                <option value="">No donation</option>
                <option value="5">$5</option>
                <option value="10">$10</option>
                <option value="20">$20</option>
                <option value="50">$50</option>
                <option value="other">Other amount</option>
              </select>

              <div id="donate-cta-wrap" class="donate-cta-wrap">
                <a
                  id="btn-humane-donate"
                  class="btn-donate"
                  href="${paypalBaseUrl}"
                  target="_blank"
                  rel="noopener noreferrer"
                >DONATE</a>
                <p id="donate-helper" class="donate-helper"></p>
              </div>

              <p class="separate-note">
                Donations are a separate PayPal payment from tournament entry — never combined into one amount.
              </p>
            </div>
          </div>

          <p class="footnote">
            Honoring Jade while celebrating Chris Aldridge's 44th birthday and Cloneapalooza's 750th Event. Chris's birthday party follows the tournament — around 10 PM.<br />
            ${footnote}
          </p>
        </div>

        <div class="flyer-card">
          <img
            src="/assets/rack-em-for-jade-flyer.jpg"
            width="1200"
            height="1500"
            alt="Rack 'Em for Jade: 3rd Annual Humane Society Fundraiser main event flyer — Saturday, January 9, 2027 at The Penalty Box in Lakewood, WA"
          />
        </div>
      </div>
    </header>

    <section class="grid-2" aria-label="Prize Pool and Humane Society Impact">
      <article class="card">
        <h2>Over $3,000 in Prizes* ($3,300 Pool* &bull; 12 Paid)</h2>
        <p style="margin-top:0;font-size:0.95rem;">
          <strong>$3,300 prize pool at a full field of 48</strong>, with <strong>$1,000 to the winner</strong> and <strong>12 players paid</strong> across natural double-elimination tie groups:
        </p>
        <div class="payout-grid">
          <div class="pay-tile first"><div class="place">1st</div><div class="amt">$1,000</div></div>
          <div class="pay-tile"><div class="place">2nd</div><div class="amt">$500</div></div>
          <div class="pay-tile"><div class="place">3rd</div><div class="amt">$350</div></div>
          <div class="pay-tile"><div class="place">4th</div><div class="amt">$300</div></div>
          <div class="pay-tile"><div class="place">5th–6th</div><div class="amt">$200 ea</div></div>
          <div class="pay-tile"><div class="place">7th–8th</div><div class="amt">$175 ea</div></div>
          <div class="pay-tile"><div class="place">9th–12th</div><div class="amt">$100 ea</div></div>
        </div>

        <h3>Format &amp; Field Scaling (TD Fee $6/Player)</h3>
        <table>
          <thead><tr><th>Field</th><th>Prize Pool</th><th>Humane Society</th><th>TD</th><th>Paid</th></tr></thead>
          <tbody>
            <tr><td><strong>48</strong></td><td><strong>$3,300</strong></td><td>$1,012 + $200 greens = <strong>$1,212</strong></td><td>$288</td><td>12 places</td></tr>
            <tr><td><strong>32</strong></td><td><strong>$2,060</strong></td><td>$748 + $200 greens = <strong>$948</strong></td><td>$192</td><td>8 places</td></tr>
            <tr><td><strong>24</strong></td><td><strong>$1,420</strong></td><td>$636 + $200 greens = <strong>$836</strong></td><td>$144</td><td>6 places</td></tr>
          </tbody>
        </table>
        <p class="footnote">
          Modified 9-Ball &bull; Double Elimination &bull; FargoRate 575 max (only skill cap) &bull; Call the 9 &bull; No golden breaks &bull; 25-min races + 5-min transitions.<br />
          ${footnote}
        </p>
      </article>

      <article class="card card-green">
        <h2>Benefiting the Humane Society</h2>
        <p style="margin-top:0;">
          The <strong>Humane Society for Tacoma &amp; Pierce County</strong> gets <strong>$20 per player plus any overrun</strong> — <strong>$1,012 from entries at a full field</strong>, and <strong>$1,212 total with The Penalty Box's $200 donated greens fees</strong>.*
        </p>
        <div class="callout">
          <strong>Humane Society On Site Jan 9:</strong> Accepting cash &amp; supply donations on site with adoption info and community resources. <strong>Spectators are free.</strong>
        </div>

        <h3>Supply Drive — Bins Open From Dec 21</h3>
        <p style="margin:0;">
          Collecting new or clean <strong>pet food, supplies, toys, clean blankets, and potty pads</strong> — donation bins at <strong>The Penalty Box</strong> (2510 84th St S #15, Lakewood, WA 98499) and <strong>Aldridge Auto</strong> (5115 66th St W, Unit B, University Place, WA 98467) from <strong>December 21</strong>.
        </p>
        <p class="footnote">${footnote}</p>
      </article>
    </section>

    <section class="grid-2" aria-label="Day-Of Side Pots and Event Info">
      <article class="card">
        <h2>Day-Of Side Pots (In-Person Only &bull; 100% to Players)</h2>
        <p style="margin-top:0;font-size:0.94rem;">
          All side pots are <strong>day-of, in-person only at The Penalty Box</strong> and pay <strong>100% to players</strong> (no online side-pot buy-ins, no Calcutta):
        </p>
        <ul>
          <li><strong>Speed Pool (Intermission 1):</strong> $50 entry &bull; pays <strong>$250 1st / $150 2nd</strong> (8 players).</li>
          <li><strong>WTA $20:</strong> Split 3 ways — Top Pool, Bottom Pool, and Top Female Finisher.</li>
          <li><strong>10-Ball Progressive Raffle (Intermission 2):</strong> $5 a ticket or 5 for $20 &bull; <strong>winner take all</strong>.</li>
        </ul>
      </article>

      <article class="card">
        <h2>Venue, Schedule &amp; Event Details</h2>
        <ul>
          <li><strong>Date:</strong> Saturday, January 9, 2027</li>
          <li><strong>Venue:</strong> The Penalty Box, 2510 84th St S #15, Lakewood, WA 98499</li>
          <li><strong>Schedule:</strong> Doors 11:00 AM &bull; Player meeting 11:45 AM &bull; Game on at noon.</li>
          <li><strong>Admission:</strong> <strong>Spectators are free.</strong></li>
          <li><strong>Confirm Your Spot:</strong> Text <strong>253-346-7093</strong> after sending your $100 PayPal entry.</li>
          <li><strong>Facebook Event:</strong> <a href="${fbEventUrl}" target="_blank" rel="noopener noreferrer">facebook.com/events/3533690623471571</a></li>
        </ul>
        <p class="footnote">
          Chris's birthday party follows the tournament — around 10 PM.
        </p>
      </article>
    </section>

    <section class="grid-2" aria-label="Charity Auction">
      <article class="card card-green">
        <h2>New — Charity Auction</h2>
        <p style="margin-top:0;">
          We&rsquo;re accepting donated items, services, and gift cards for a charity auction — <strong>silent auction during play, live auction at the second intermission</strong> — every dollar goes to the Humane Society for Tacoma &amp; Pierce County. Text <strong>253-346-7093</strong> to donate something.
        </p>
        <p style="margin:0;">
          <strong>First donor:</strong> Hive Provisions + Refillery (Tacoma) — a $50 gift card, donated on day one of the campaign.
        </p>
      </article>

      <article class="card">
        <h2>Can&rsquo;t Play or Can&rsquo;t Make It?</h2>
        <p style="margin-top:0;">
          You can still donate an item, service, or gift card to the charity auction — every dollar goes to the Humane Society for Tacoma &amp; Pierce County.
        </p>
        <p style="margin:0;">
          Optional cash donations are welcome too — give any amount at <a href="${paypalBaseUrl}" target="_blank" rel="noopener noreferrer">PayPal.Me/ChrisAldridge883</a>, or drop cash in the donation bins at The Penalty Box on the day.
        </p>
      </article>
    </section>

    <footer>
      <strong>${eventName}</strong> &bull; Saturday, January 9, 2027 &bull; The Penalty Box, 2510 84th St S #15, Lakewood, WA 98499<br />
      Doors 11 AM &bull; Player meeting 11:45 AM &bull; Game on at noon &bull; Spectators are free.<br />
      Rack &rsquo;Em for Jade — search &ldquo;rack em for jade&rdquo; on Facebook or Google &bull; Event: <a href="${fbEventUrl}" target="_blank" rel="noopener noreferrer">facebook.com/events/3533690623471571</a><br />
      #rackemforjade #RackEmForJade #TacomaPool #PNWPool #PoolTournament #9Ball #HumaneSociety #Tacoma #Lakewood #CharityEvent<br />
      ${footnote} &bull; Hosted on <a href="${canonicalBase}/">aldridgeautosupply.com</a>
    </footer>
  </main>

  <script>
    (function () {
      var selectEl = document.getElementById('hs-donation-select');
      var wrapEl = document.getElementById('donate-cta-wrap');
      var btnEl = document.getElementById('btn-humane-donate');
      var helperEl = document.getElementById('donate-helper');
      var base = '${paypalBaseUrl}';
      if (!selectEl || !wrapEl || !btnEl) return;

      function updateDonationButton() {
        var val = selectEl.value;
        if (!val) {
          wrapEl.classList.remove('is-visible');
          btnEl.setAttribute('href', base);
          btnEl.textContent = 'DONATE';
          if (helperEl) helperEl.textContent = '';
          return;
        }
        if (val === 'other') {
          btnEl.setAttribute('href', base);
          btnEl.textContent = 'DONATE';
          if (helperEl) helperEl.textContent = 'Opens paypal.me/ChrisAldridge883 in a new tab so you can enter any donation amount (separate from entry).';
        } else {
          var amt = encodeURIComponent(val);
          btnEl.setAttribute('href', base + '/' + amt);
          btnEl.textContent = 'DONATE';
          if (helperEl) helperEl.textContent = 'Opens paypal.me/ChrisAldridge883/' + amt + ' ($' + amt + ' separate donation to the Humane Society).';
        }
        wrapEl.classList.add('is-visible');
      }

      selectEl.addEventListener('change', updateDonationButton);
      updateDonationButton();
    })();
  </script>
</body>
</html>`;
}

module.exports = { renderRackEmForJadePage };
