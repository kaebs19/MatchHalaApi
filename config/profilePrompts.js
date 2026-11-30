// 💬 أسئلة التعارف في الملف (٣٠ نوفمبر، طلب المالك) — قائمة ثابتة بمفاتيح؛ المستخدم يختار حتى 3 ويجيب.
// ⚠️ لا تغيّر مفتاحاً قائماً (الأجوبة محفوظة به) — أضف في النهاية، والمحذوف يختفي من الملفات بصمت.

const PROFILE_PROMPTS = [
    { key: 'laugh', ar: 'أكثر شي يضحكني…', en: 'What makes me laugh the most…' },
    { key: 'perfectDay', ar: 'يومي المثالي…', en: 'My perfect day…' },
    { key: 'vacation', ar: 'عطلتي المثالية…', en: 'My ideal vacation…' },
    { key: 'greenFlag', ar: 'أكثر صفة تعجبني في الشخص…', en: 'A green flag for me…' },
    { key: 'dealbreaker', ar: 'ما أتحمّل…', en: "I can't stand…" },
    { key: 'weekend', ar: 'عطلة نهاية الأسبوع عندي…', en: 'My weekends look like…' },
    { key: 'food', ar: 'أكلة ما أقدر أقاومها…', en: "A food I can't resist…" },
    { key: 'hobby', ar: 'هوايتي اللي ما يعرفها كثير…', en: 'A hobby few people know about…' },
    { key: 'dream', ar: 'حلم أبي أحققه…', en: 'A dream I want to achieve…' },
    { key: 'unpopular', ar: 'رأي غير شائع عندي…', en: 'An unpopular opinion I have…' },
    { key: 'song', ar: 'أغنية/قصيدة تمثّلني…', en: 'A song or poem that describes me…' },
    { key: 'proud', ar: 'شي أفتخر فيه…', en: "Something I'm proud of…" },
    { key: 'firstDate', ar: 'أول لقاء مثالي بالنسبة لي…', en: 'My ideal first meeting…' },
    { key: 'talkAbout', ar: 'أقدر أتكلم ساعات عن…', en: 'I could talk for hours about…' },
    { key: 'teaOrCoffee', ar: 'قهوة ولا شاي؟ ولماذا…', en: 'Coffee or tea, and why…' },
    { key: 'travel', ar: 'مكان أبي أزوره…', en: 'A place I want to visit…' },
    { key: 'lifeMotto', ar: 'شعاري في الحياة…', en: 'My life motto…' },
    { key: 'smallThing', ar: 'شي بسيط يسعدني…', en: 'A small thing that makes me happy…' },
    { key: 'superpower', ar: 'لو عندي قوة خارقة بتكون…', en: 'If I had a superpower, it would be…' },
    { key: 'lookingFor', ar: 'أبحث عن شخص…', en: "I'm looking for someone who…" }
];

const PROMPTS_MAX = 3;
const PROMPT_ANSWER_MAX = 150;
const byKey = new Map(PROFILE_PROMPTS.map(p => [p.key, p]));

/** للعرض: السؤال بالعربية والإنجليزية + الجواب — المفاتيح المحذوفة تُسقط */
function serializePrompts(prompts) {
    return (prompts || [])
        .filter(p => p?.answer && byKey.has(p.key))
        .slice(0, PROMPTS_MAX)
        .map(p => ({ key: p.key, question: byKey.get(p.key).ar, questionEn: byKey.get(p.key).en, answer: p.answer }));
}

module.exports = { PROFILE_PROMPTS, PROMPTS_MAX, PROMPT_ANSWER_MAX, serializePrompts, byKey };
