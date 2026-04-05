import { logger, schedules } from "@trigger.dev/sdk/v3";
import Anthropic from "@anthropic-ai/sdk";

const BOB_EMAIL = "robertchelala@gmail.com";

// Refresh OAuth token using the refresh token
async function getAccessToken(): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN!,
      grant_type: "refresh_token",
    }),
  });
  const data = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`Token refresh failed (${res.status}): ${data.error} — ${data.error_description}`);
  }
  return data.access_token;
}

async function gmailGet(token: string, path: string, params?: Record<string, string>) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json();
}

async function calendarGet(token: string, params: Record<string, string>) {
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json();
}

async function gmailSend(token: string, raw: string) {
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gmail send failed (${res.status}): ${err}`);
  }
  return res.json();
}

export const morningBriefing = schedules.task({
  id: "morning-briefing-daily",
  // 7:00 AM MST = 14:00 UTC (Phoenix = UTC-7, no DST year-round)
  cron: "0 14 * * *",
  maxDuration: 300,
  run: async (payload) => {
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const token = await getAccessToken();

    // --- Time window ---
    // Trigger fires at 14:00 UTC = 7:00 AM MST
    // Email window: 5pm yesterday MST → 7am today MST = 00:00 UTC → 14:00 UTC today
    const now = payload.timestamp ?? new Date();
    const windowEnd = now.getTime();
    const windowStart = new Date(now);
    windowStart.setUTCHours(0, 0, 0, 0);

    // Display date in Phoenix MST (UTC-7)
    const phoenixNow = new Date(now.getTime() - 7 * 60 * 60 * 1000);
    const dayNames = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const displayDate = `${dayNames[phoenixNow.getUTCDay()]}, ${monthNames[phoenixNow.getUTCMonth()]} ${phoenixNow.getUTCDate()}, ${phoenixNow.getUTCFullYear()}`;

    logger.log("Running morning briefing", { displayDate });

    // --- Fetch overnight emails ---
    const formatGmailDate = (d: Date) =>
      `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;

    const listData = await gmailGet(token, "messages", {
      q: `after:${formatGmailDate(windowStart)} -in:sent -in:drafts -in:spam`,
      maxResults: "25",
    }) as { messages?: { id: string }[] };

    const messageRefs = listData.messages || [];
    const emailDetails: string[] = [];

    for (const ref of messageRefs) {
      const msg = await gmailGet(token, `messages/${ref.id}`, {
        format: "metadata",
        metadataHeaders: "From,Subject,Date",
      }) as {
        internalDate?: string;
        snippet?: string;
        payload?: { headers?: { name: string; value: string }[] };
      };

      const internalDate = parseInt(msg.internalDate || "0");
      if (internalDate < windowStart.getTime() || internalDate > windowEnd) continue;

      const headers = msg.payload?.headers || [];
      const from = headers.find((h) => h.name === "From")?.value || "Unknown";
      const subject = headers.find((h) => h.name === "Subject")?.value || "(no subject)";
      const date = headers.find((h) => h.name === "Date")?.value || "";
      const snippet = msg.snippet || "";

      emailDetails.push(`From: ${from}\nSubject: ${subject}\nDate: ${date}\nSnippet: ${snippet}`);
    }

    logger.log(`Found ${emailDetails.length} emails in window`);

    // --- Fetch today's calendar events ---
    // Today in MST: midnight MST = 07:00 UTC, end of day = 07:00 UTC next day
    const calStart = new Date(windowStart);
    calStart.setUTCHours(7, 0, 0, 0);
    const calEnd = new Date(calStart);
    calEnd.setUTCDate(calEnd.getUTCDate() + 1);

    const calData = await calendarGet(token, {
      timeMin: calStart.toISOString(),
      timeMax: calEnd.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
    }) as { items?: { summary?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; location?: string; hangoutLink?: string; organizer?: { displayName?: string; email?: string } }[] };

    const events = calData.items || [];
    const eventDetails: string[] = events.map((e) => {
      const start = e.start?.dateTime || e.start?.date || "";
      const end = e.end?.dateTime || e.end?.date || "";
      return [
        `Title: ${e.summary || "(no title)"}`,
        `Start: ${start}`,
        `End: ${end}`,
        `Location: ${e.location || e.hangoutLink || ""}`,
        `Organizer: ${e.organizer?.displayName || e.organizer?.email || ""}`,
      ].join("\n");
    });

    logger.log(`Found ${eventDetails.length} calendar events`);

    // --- Call Claude to format the briefing ---
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 2048,
      messages: [{
        role: "user",
        content: `You are formatting Bob Chelala's daily Morning Briefing. Bob works at Phoenix Children's Hospital in Phoenix, AZ. All times must be shown in Phoenix MST (UTC-7). Never show UTC.

Today's date: ${displayDate}

OVERNIGHT EMAILS (${emailDetails.length} emails, 5pm yesterday MST → 7am today MST):
${emailDetails.length > 0 ? emailDetails.join("\n---\n") : "No emails received overnight."}

TODAY'S CALENDAR EVENTS (${eventDetails.length} events):
${eventDetails.length > 0 ? eventDetails.join("\n---\n") : "No events scheduled today."}

Format the briefing exactly as:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🌅 MORNING BRIEFING — ${displayDate}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📧 OVERNIGHT EMAILS (5pm yesterday → 7am today)
[N] emails received

1. [Time in MST] | From: [Sender Name only, no email address]
   Subject: [Subject Line]
   Preview: [One-sentence summary]

(Prioritize clinical stakeholders first: Dr. Shaw, Dr. Shishov, Dr. Winegard, Dr. Bernatavicius, Dr. Bains, Dr. Whitaker, Dan Koch, Karen, Nate from pharmacy)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📅 TODAY'S MEETINGS
[N] meetings scheduled

• [Start Time MST] – [End Time MST] | [Event Title]
  [Location or meeting link if available]
  [Organizer name if not Bob]

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

⚡ QUICK ACTIONS   ← ONLY include if something needs attention
• [Flag emails needing a reply, questions directed at Bob, meetings starting within 2 hours of 7am]

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Rules:
- Omit the ⚡ Quick Actions section entirely if nothing is actionable
- Email previews must be exactly 1 sentence
- All times in MST only`,
      }],
    });

    const briefing = (response.content[0] as { type: string; text: string }).text;

    // --- Send the briefing email ---
    const subject = `☕ Morning Briefing — ${displayDate}`;
    // RFC 2047 base64 encoding required for non-ASCII characters in subject
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`;
    // Base64-encode body in 76-char lines (RFC 2045)
    const bodyBase64 = Buffer.from(briefing, "utf-8").toString("base64").match(/.{1,76}/g)!.join("\r\n");
    const raw = [
      `From: ${BOB_EMAIL}`,
      `To: ${BOB_EMAIL}`,
      `Subject: ${encodedSubject}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=utf-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      bodyBase64,
    ].join("\r\n");

    await gmailSend(token, Buffer.from(raw).toString("base64url"));

    logger.log("Morning briefing sent!", { subject, emails: emailDetails.length, events: eventDetails.length });
    return { success: true, emails: emailDetails.length, events: eventDetails.length };
  },
});
