#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <arpa/inet.h>

// One ephemeral session per explicit send. Only HTTPS to the selected LAN host is allowed.
@interface RWGatewayRequest : NSObject <NSURLSessionDataDelegate>
@property(nonatomic, strong) NSMutableData *body;
@property(nonatomic, copy) RCTPromiseResolveBlock resolve;
@property(nonatomic, copy) RCTPromiseRejectBlock reject;
@end

@implementation RWGatewayRequest
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completionHandler {
  completionHandler(nil);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task
 didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completion {
  BOOL ok = [response isKindOfClass:NSHTTPURLResponse.class] &&
      ((NSHTTPURLResponse *)response).statusCode == 200 && response.expectedContentLength <= 4096;
  completion(ok ? NSURLSessionResponseAllow : NSURLSessionResponseCancel);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
  if (data.length > 4096 - self.body.length) {
    [task cancel];
  } else {
    [self.body appendData:data];
  }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  id receipt = error ? nil : [NSJSONSerialization JSONObjectWithData:self.body options:0 error:NULL];
  NSInteger status = [task.response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)task.response).statusCode : 0;
  if (status == 403) {
    self.reject(@"gateway_code", @"The gateway declined the access code.", nil);
  } else if (status == 404) {
    self.reject(@"gateway_route", @"This gateway does not serve the selected XBT network.", nil);
  } else if ([receipt isKindOfClass:NSDictionary.class]) {
    self.resolve(receipt);
  } else {
    self.reject(@"gateway_receipt", @"No verifiable gateway receipt. Check transaction status before sending again.", nil);
  }
  [session finishTasksAndInvalidate];
}
@end

@interface ReticulumGateway : NSObject <RCTBridgeModule>
@end

@implementation ReticulumGateway
RCT_EXPORT_MODULE();
+ (BOOL)requiresMainQueueSetup { return NO; }

RCT_EXPORT_METHOD(submit:(NSString *)address token:(NSString *)token hex:(NSString *)hex network:(NSString *)network
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  NSURLComponents *url = [NSURLComponents componentsWithString:address];
  NSString *host = url.host.lowercaseString;
  struct in_addr ip;
  BOOL local = host.length > 6 && [host hasSuffix:@".local"];
  if (host && inet_pton(AF_INET, host.UTF8String, &ip) == 1) {
    uint32_t n = ntohl(ip.s_addr);
    local = (n >> 24) == 10 || (n >> 20) == 0xac1 || (n >> 16) == 0xc0a8 || (n >> 24) == 127;
  }
  if (![url.scheme.lowercaseString isEqual:@"https"] || !local || url.user || url.password ||
      url.query || url.fragment || (url.path.length && ![url.path isEqual:@"/"]) ||
      (url.port && (url.port.integerValue < 1 || url.port.integerValue > 65535)) ||
      !token.length || token.length > 256 || [token rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound ||
      (![network isEqual:@"main"] && ![network isEqual:@"regtest"]) ||
      !hex.length || hex.length > 200000 || hex.length % 2) {
    reject(@"gateway_input", @"Enter the local HTTPS gateway address and its access code.", nil);
    return;
  }
  url.path = [NSString stringWithFormat:@"/v1/xbt/%@/transactions", network];
  NSURL *endpoint = url.URL;
  if (!endpoint) {
    reject(@"gateway_url", @"Invalid local gateway address.", nil);
    return;
  }
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:endpoint];
  request.HTTPMethod = @"POST";
  [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
  [request setValue:@"text/plain" forHTTPHeaderField:@"Content-Type"];
  request.HTTPBody = [hex dataUsingEncoding:NSASCIIStringEncoding];
  NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  config.allowsCellularAccess = NO;
  config.URLCredentialStorage = nil;
  config.HTTPCookieStorage = nil;
  config.URLCache = nil;
  config.timeoutIntervalForRequest = 85;
  config.timeoutIntervalForResource = 90;
  RWGatewayRequest *reader = [RWGatewayRequest new];
  reader.body = [NSMutableData data];
  reader.resolve = resolve;
  reader.reject = reject;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:config delegate:reader delegateQueue:nil];
  [[session dataTaskWithRequest:request] resume];
}
@end
