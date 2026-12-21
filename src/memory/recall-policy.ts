import type { RecalledFact } from "./hindsight.ts";

const GENERIC = new Set(`
	a about after again all already also an and any anything are as at back be been before better but by
	can check come continue could did do does doing done else ever explain fine fix fixed for from get go goes going
	good got had happen happened happening has have he here him how hows i if in is it its just keep last later
	let look looks make me more much new next no now of ok okay on one ones or other out over please
	progress ready really reply right same say see send sent she should show so some something status still sure
	tell than thanks that thats the them then there these they thing think this those to today too try up update
	updates us was way we well were what whats when where which who why will with working would yes yet you
	ah alright both broken bye cheers didnt dont enough fair finish first give great hello hey hi hmm k
	lol makes mean nah not perfect proceed quite second sense sounds start thank thx wait works wrong yeah yep
	algo algun alguna ahora bien como con cual cuando de del el ella en es eso esta este hay la las lo los mas
	me nada novedad novedades o otra otro para pero por porque que se si sigue sin su te tu un una y ya paso
	gracias vale va vamos todo tal listo nuevas avances entonces seguimos continua vez
	acuerdo adelante ahi al andas asi bueno buenas claro dale dos entiendo era ese espera estas favor
	funciona funcionar funciono haz hola luego mal mejor mil muy nos parece perfecto puedes segundo siguiente
	tiene todavia sentido ves vemos despues hacer nuevo otros queda quedo mucho igual
`.trim().split(/\s+/));

export function shouldSkipAutomaticRecall(query: string): boolean {
	const words = query.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/['’]/g, "")
		.match(/[\p{L}\p{N}]+/gu) ?? [];
	const phrase = words.join(" ");
	if (/\b(?:what|where|who|when|how) (?:do|did|am|was|have|had|can|could|should|will|would) i\b/.test(phrase)) return false;
	if (/\b(?:(?:what|whats|which|who|how) (?:\w+ ){0,5}(?:for|about) me|(?:que|como|cuando|cual) me)\b/.test(phrase)) return false;
	return words.every((word) => GENERIC.has(word));
}

export function nearBestFacts(facts: RecalledFact[]): RecalledFact[] {
	let best = -Infinity;
	for (const fact of facts) best = Math.max(best, fact.scores?.semantic ?? -Infinity);
	return facts.filter((fact) => {
		const score = fact.scores?.semantic;
		return score == null || best - score <= 0.1 + Number.EPSILON;
	});
}
