declare module 'xml2js' {
  export function parseStringPromise(input:string, options:{explicitArray:boolean; strict:boolean; explicitChildren?:boolean; preserveChildrenOrder?:boolean; charsAsChildren?:boolean; includeWhiteChars?:boolean}): Promise<Record<string,unknown>>;
}
