# Table Loyalty backend

One server for many restaurants. Guests scan a QR code, claim a birthday reward, ask the AI menu questions and rate their visit. Owners see guests and the message log live. Birthday messages go out on schedule.

No dependencies. Needs Node 22.5 or newer. Data is stored in one SQLite file.

## Run it in 2 minutes (no keys needed)

    cp .env.example .env        # then export the variables, or use: node --env-file=.env server.js
    npm run seed                # creates a demo restaurant, prints the guest link, owner link and owner key
    npm start                   # http://localhost:3000
    npm test                    # 26 checks

With no keys the server runs in safe mode: messages are printed to the console (MESSAGING=dry) and the AI menu uses simple keyword answers.

## Add a restaurant

    curl -X POST $BASE_URL/api/admin/restaurants -H "x-admin-key: $ADMIN_KEY" -H "content-type: application/json" \
      -d '{"name":"Mama Tayo'"'"'s Kitchen","area":"Lekki, Lagos","reward":"Free small chops platter","reviewUrl":"https://search.google.com/local/writereview?placeid=THEIR_PLACE_ID"}'

You get a guest link (put it in the QR code), an owner dashboard link and an owner key. Give the owner the key once. The dashboard has a QR code you can print.

## Go live

1. **Host it** anywhere that runs Node 22.5+ with a persistent disk (a small VPS, Railway, Render). Set `BASE_URL` to the public https address. Back up `data.db` daily.
2. **AI menu:** set `ANTHROPIC_API_KEY`. Answers come only from each restaurant's own menu and always tell guests to confirm allergies with their server.
3. **SMS:** create a Termii account, get a sender ID approved, set `MESSAGING=termii`, `TERMII_API_KEY`, `TERMII_SENDER_ID`.
4. **WhatsApp:** set up the WhatsApp Business Platform in Meta Business Manager, then create and get approved a template named `birthday_reward` with three variables:
   `Hi {{1}}, your birthday is coming up! We have a gift for you: {{2}}. Show this message to your server until {{3}}.`
   Set `MESSAGING=whatsapp`, `WA_PHONE_NUMBER_ID`, `WA_ACCESS_TOKEN`. The scheduler sends first name, reward and expiry date as the variables.
5. **Opt-out:** every message says "Reply STOP". Wire your provider's inbound-message webhook to `POST /api/optout` with `{"phone":"+234..."}`, or opt guests out by hand until you do.
6. **Privacy:** the form records consent. Before collecting real numbers, check your wording and data handling against the Nigeria Data Protection Act, and tell each restaurant they are responsible for their guest list.

## How messages are scheduled

Each guest gets a welcome message on sign-up, a gift notice 7 days before their birthday, a reminder 3 days before, and a "bring a friend" message 3 days after. Late sign-ups get the gift notice straight away. Messages older than 2 days are skipped instead of sent late. The scheduler runs every 15 minutes. Set `SEND_AFTER_HOUR=9` to hold daily messages until 9am Lagos time.

## Not tested against live services

The Termii, WhatsApp and Anthropic calls follow each provider's published API but were written without live credentials. Send one real message and one real AI question before you onboard a restaurant. Everything else is covered by `npm test`.
