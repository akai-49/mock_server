/**
 * Audience scenario pack: one made-up visitor per scenario, with the exact events
 * that should put that visitor in (or keep them out of) one MSuite website audience.
 *
 * `target` is the audience name after the "LIVE TEST · " prefix that MSuite used
 * when it created the test audiences. Pure data: safe for browser and Node.js.
 * A visitor can also land in other audiences (for example every visitor with a
 * PageView joins "All website visitors"); `target` names the one being checked.
 */

/** Event shapes: `name` is the Meta event, `path` the page, `customData` the rule fields. */
const pageView = (path) => ({ name: "PageView", path });
const viewContent = (customData = {}, path = "/product") => ({ name: "ViewContent", path, customData });
const addToCart = (path = "/cart") => ({ name: "AddToCart", path, customData: { currency: "INR", value: 999 } });
const checkout = () => ({ name: "InitiateCheckout", path: "/checkout", customData: { currency: "INR", value: 999 } });
const purchase = () => ({ name: "Purchase", path: "/thank-you", customData: { currency: "INR", value: 999 } });
const lead = (tier) => ({ name: "Lead", path: "/contact", customData: { intent_tier: tier } });

export const AUDIENCE_SCENARIOS = [
	{ key: "home_visitor", target: "All website visitors 30d", expect: "in", events: [pageView("/")] },
	{ key: "pricing_page_visitor", target: "Pages containing pricing", expect: "in", events: [pageView("/pricing?plan=pro")] },
	{ key: "about_page_visitor", target: "Pages containing pricing", expect: "out", events: [pageView("/about")] },
	{ key: "viewcontent_visitor", target: "Event ViewContent", expect: "in", events: [viewContent()] },
	{ key: "addtocart_once", target: "Event AddToCart min 2 times", expect: "out", events: [addToCart()] },
	{ key: "addtocart_twice", target: "Event AddToCart min 2 times", expect: "in", events: [addToCart(), addToCart()] },
	{ key: "addtocart_no_purchase", target: "Event AddToCart excl Purchase", expect: "in", events: [addToCart()] },
	{ key: "addtocart_then_purchase", target: "Event AddToCart excl Purchase", expect: "out", events: [addToCart(), purchase()] },
	{
		key: "content_filters_match",
		target: "Event ViewContent content filters",
		expect: "in",
		events: [viewContent({ content_category: "courses", content_type: "product", content_ids: ["SKU-1"] })],
	},
	{
		key: "content_filters_wrong_category",
		target: "Event ViewContent content filters",
		expect: "out",
		events: [viewContent({ content_category: "shoes", content_type: "product", content_ids: ["SKU-1"] })],
	},
	{ key: "lead_intent_high", target: "Event Lead intent high+medium", expect: "in", events: [lead("high")] },
	{ key: "lead_intent_medium", target: "Event Lead intent high+medium", expect: "in", events: [lead("medium")] },
	{ key: "lead_intent_low", target: "Event Lead intent high+medium", expect: "out", events: [lead("low")] },
	{ key: "saas_plan_selected", target: "Template saas_plan_selected_no_trial", expect: "in", events: [addToCart("/plans")] },
	{ key: "saas_plan_then_trial", target: "Template saas_plan_selected_no_trial", expect: "out", events: [addToCart("/plans"), checkout()] },
	{ key: "saas_trial_started", target: "Template saas_trial_no_payment", expect: "in", events: [checkout()] },
	{ key: "saas_trial_then_paid", target: "Template saas_trial_no_payment", expect: "out", events: [checkout(), purchase()] },
	{
		key: "pricing_3x_match",
		target: "Template saas_pricing_3x_no_plan",
		expect: "in",
		events: [1, 2, 3].map(() => viewContent({ content_category: "pricing" }, "/pricing")),
	},
	{
		key: "pricing_3x_only_twice",
		target: "Template saas_pricing_3x_no_plan",
		expect: "out",
		events: [1, 2].map(() => viewContent({ content_category: "pricing" }, "/pricing")),
	},
	{
		key: "pricing_3x_then_plan",
		target: "Template saas_pricing_3x_no_plan",
		expect: "out",
		events: [...[1, 2, 3].map(() => viewContent({ content_category: "pricing" }, "/pricing")), addToCart("/plans")],
	},
	{ key: "uni_application_started", target: "Template uni_application_no_submission", expect: "in", events: [checkout()] },
	{ key: "uni_application_submitted", target: "Template uni_application_no_submission", expect: "out", events: [checkout(), purchase()] },
	{
		key: "uni_course_viewed",
		target: "Template uni_course_viewed_no_application",
		expect: "in",
		events: [viewContent({ content_type: "course" }, "/courses/mba")],
	},
	{
		key: "uni_course_then_applied",
		target: "Template uni_course_viewed_no_application",
		expect: "out",
		events: [viewContent({ content_type: "course" }, "/courses/mba"), checkout()],
	},
	{ key: "uni_shortlisted", target: "Template uni_shortlisted_no_application", expect: "in", events: [addToCart("/shortlist")] },
	{
		key: "uni_shortlisted_then_applied",
		target: "Template uni_shortlisted_no_application",
		expect: "out",
		events: [addToCart("/shortlist"), checkout()],
	},
];
