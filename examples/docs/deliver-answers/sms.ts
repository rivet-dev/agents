// Sends a text with Twilio's REST API.
export async function sendSms(to: string, body: string) {
	const sid = process.env.TWILIO_ACCOUNT_SID;
	const auth = btoa(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`);
	const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
		method: "POST",
		headers: { authorization: `Basic ${auth}` },
		body: new URLSearchParams({ To: to, From: process.env.TWILIO_PHONE_NUMBER ?? "", Body: body }),
	});
	if (!response.ok) throw new Error(`Twilio returned ${response.status}.`);
}
