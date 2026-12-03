import type { NextConfig } from "next";
const config: NextConfig = {
  poweredByHeader: false,
  async rewrites() {
    // All feed-host paths land in the public wire namespace, including unknown paths.
    return {beforeFiles:[
      {source:'/:path*',has:[{type:'host' as const,value:'feed\\.bittrees\\.org'}],destination:'/watch-wire/:path*'},
      ...[['/watch-wire','index.html'],['/watch-wire/sitemap.xml','sitemap.xml'],['/watch-wire/desk.js','desk.js'],['/watch-wire/archive.js','archive.js'],['/watch-wire/semantic.js','semantic.js'],['/watch-wire/bubble-map.js','bubble-map.js'],['/watch-wire/desk.css','desk.css'],['/watch-wire/how-feed-works','how-feed-works.html'],['/watch-wire/word-map-library','word-map-library.html']]
        .map(([source,file])=>({source,destination:'/watch-desk/'+file})),
      {source:'/watch-wire/favicon.ico',destination:'/brand/tbn-32.png'},
    ],afterFiles:[],fallback:[]};
  },
  async headers() {
    return [
      {source:"/api/:path*",headers:[{key:"X-Robots-Tag",value:"noindex, nofollow"}]},
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};
export default config;
