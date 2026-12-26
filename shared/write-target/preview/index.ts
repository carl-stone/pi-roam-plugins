export default {
	group: "collaborate",
	summary: "Check where a worker file write will land before creating its parent folders.",
	entry: "Worker: [`resolveWriteTarget`](worker.ts).",
	caption: "A regular file needs explicit approval to overwrite.",
	html: '<div class="demo-line"><code>reports/draft.xlsx</code><span>Overwrite required</span></div>',
};
