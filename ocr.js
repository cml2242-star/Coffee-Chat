// Reads the text in an image using macOS Vision (Live Text). Used by server.js.
// Run: osascript -l JavaScript ocr.js /path/to/image.png
ObjC.import('Foundation'); ObjC.import('Vision');
function run(argv){
  const url=$.NSURL.fileURLWithPath(argv[0]);
  const req=$.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel=0; req.usesLanguageCorrection=true;
  const h=$.VNImageRequestHandler.alloc.initWithURLOptions(url,$({}));
  const err=Ref(); h.performRequestsError($([req]),err);
  const res=req.results; const out=[];
  for(let i=0;i<res.count;i++){const c=res.objectAtIndex(i).topCandidates(1); if(c.count) out.push(ObjC.unwrap(c.objectAtIndex(0).string));}
  return out.join('\n');
}
