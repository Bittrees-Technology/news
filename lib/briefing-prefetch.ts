// Load the next page near the end of the buffer. Publication is independent of account state.
export function shouldPrefetchBriefings(options:{loading:boolean;next:string|null;error:string;visible:number}) {
 return !options.loading && !!options.next && !options.error && options.visible<=4;
}
