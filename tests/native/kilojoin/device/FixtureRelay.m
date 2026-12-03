#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(KiloJoinFixtureRelay, NSObject)
RCT_EXTERN_METHOD(start:(NSString *)ack resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(observations:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stop)
@end
