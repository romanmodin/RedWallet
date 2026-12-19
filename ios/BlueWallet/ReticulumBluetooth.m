#import <CoreBluetooth/CoreBluetooth.h>
#import <React/RCTBridgeModule.h>

static NSString *const RWFrame = @"B942A821-68AB-406C-A116-C61C796524ED";
static NSString *const RWReceipt = @"B942A822-68AB-406C-A116-C61C796524ED";

@interface ReticulumBluetooth : NSObject <RCTBridgeModule, CBCentralManagerDelegate, CBPeripheralDelegate>
@property(nonatomic, strong) CBCentralManager *central;
@property(nonatomic, strong) CBPeripheral *peer;
@property(nonatomic, strong) CBUUID *service;
@property(nonatomic, strong) CBCharacteristic *frame;
@property(nonatomic, strong) CBCharacteristic *receipt;
@property(nonatomic, strong) NSData *packet;
@property(nonatomic) NSUInteger offset;
@property(nonatomic, strong) NSTimer *deadline;
@property(nonatomic, copy) RCTPromiseResolveBlock resolve;
@property(nonatomic, copy) RCTPromiseRejectBlock reject;
@end

@implementation ReticulumBluetooth
RCT_EXPORT_MODULE();
+ (BOOL)requiresMainQueueSetup { return NO; }
// Opt-in in a dedicated QA build's bundled Info.plist; ordinary Release builds omit this key.
- (NSDictionary *)constantsToExport {
  id setting = [NSBundle.mainBundle objectForInfoDictionaryKey:@"RedWalletBluetoothRegtest"];
  return @{@"regtestOnly": @([setting isKindOfClass:NSNumber.class] && [setting boolValue])};
}
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

- (void)finish:(NSString *)value error:(NSString *)message {
  if (!self.resolve) return;
  RCTPromiseResolveBlock resolve = self.resolve;
  RCTPromiseRejectBlock reject = self.reject;
  self.resolve = nil;
  self.reject = nil;
  [self.deadline invalidate];
  self.deadline = nil;
  self.peer.delegate = nil;
  self.central.delegate = nil;
  if (self.central.state == CBManagerStatePoweredOn) {
    [self.central stopScan];
    if (self.peer) [self.central cancelPeripheralConnection:self.peer];
  }
  self.peer = nil;
  self.central = nil;
  self.frame = self.receipt = nil;
  self.packet = nil;
  self.offset = 0;
  if (value) resolve(value);
  else reject(@"bluetooth_gateway", message, nil);
}

RCT_EXPORT_METHOD(exchange:(NSString *)service packet:(NSString *)encoded
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  if (self.resolve) { reject(@"busy", @"A Bluetooth transfer is already active.", nil); return; }
  NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:service];
  NSData *data = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
  if (!uuid || data.length < 29 || data.length > 100028) {
    reject(@"input", @"Invalid Bluetooth gateway request.", nil); return;
  }
  self.service = [CBUUID UUIDWithNSUUID:uuid];
  self.packet = data;
  self.resolve = resolve;
  self.reject = reject;
  self.deadline = [NSTimer scheduledTimerWithTimeInterval:150 repeats:NO block:^(NSTimer *timer) {
    [self finish:nil error:@"Bluetooth transfer timed out. Check the transaction status before trying again."];
  }];
  self.central = [[CBCentralManager alloc] initWithDelegate:self queue:dispatch_get_main_queue()];
}

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
  if (central != self.central) return;
  if (central.state == CBManagerStatePoweredOn) {
    if (!self.peer) [central scanForPeripheralsWithServices:@[self.service] options:nil];
  } else if (central.state != CBManagerStateUnknown && central.state != CBManagerStateResetting) {
    [self finish:nil error:@"Bluetooth is unavailable. Check Bluetooth and RedWallet permission."];
  }
}
- (void)centralManager:(CBCentralManager *)central didDiscoverPeripheral:(CBPeripheral *)peer
     advertisementData:(NSDictionary *)advertisementData RSSI:(NSNumber *)RSSI {
  if (central != self.central || self.peer) return;
  [central stopScan];
  self.peer = peer;
  peer.delegate = self;
  [central connectPeripheral:peer options:nil];
}
- (void)centralManager:(CBCentralManager *)central didConnectPeripheral:(CBPeripheral *)peer {
  if (peer == self.peer) [peer discoverServices:@[self.service]];
}
- (void)centralManager:(CBCentralManager *)central didFailToConnectPeripheral:(CBPeripheral *)peer error:(NSError *)error {
  if (peer == self.peer) [self finish:nil error:@"Could not connect to the Bluetooth gateway."];
}
- (void)centralManager:(CBCentralManager *)central didDisconnectPeripheral:(CBPeripheral *)peer error:(NSError *)error {
  if (peer == self.peer) [self finish:nil error:@"Gateway disconnected. Check the transaction status before trying again."];
}
- (void)peripheral:(CBPeripheral *)peer didDiscoverServices:(NSError *)error {
  if (peer != self.peer) return;
  for (CBService *svc in peer.services) {
    if (!error && [svc.UUID isEqual:self.service]) {
      [peer discoverCharacteristics:@[[CBUUID UUIDWithString:RWFrame], [CBUUID UUIDWithString:RWReceipt]] forService:svc];
      return;
    }
  }
  [self finish:nil error:@"The gateway service is unavailable."];
}
- (void)peripheral:(CBPeripheral *)peer didDiscoverCharacteristicsForService:(CBService *)service error:(NSError *)error {
  if (peer != self.peer) return;
  for (CBCharacteristic *ch in service.characteristics) {
    if ([ch.UUID isEqual:[CBUUID UUIDWithString:RWFrame]] && (ch.properties & CBCharacteristicPropertyWrite)) self.frame = ch;
    if ([ch.UUID isEqual:[CBUUID UUIDWithString:RWReceipt]] && (ch.properties & CBCharacteristicPropertyRead)) self.receipt = ch;
  }
  if (error || !self.frame || !self.receipt) { [self finish:nil error:@"Incomplete Bluetooth gateway service."]; return; }
  uint8_t start = 0;
  [peer writeValue:[NSData dataWithBytes:&start length:1] forCharacteristic:self.frame type:CBCharacteristicWriteWithResponse];
}
- (void)peripheral:(CBPeripheral *)peer didWriteValueForCharacteristic:(CBCharacteristic *)ch error:(NSError *)error {
  if (peer != self.peer || ch != self.frame) return;
  if (error) { [self finish:nil error:@"Bluetooth write failed. Check transaction status before trying again."]; return; }
  if (self.offset == self.packet.length) { [peer readValueForCharacteristic:self.receipt]; return; }
  NSUInteger max = MIN([peer maximumWriteValueLengthForType:CBCharacteristicWriteWithoutResponse], [peer maximumWriteValueLengthForType:CBCharacteristicWriteWithResponse]);
  if (max < 2) { [self finish:nil error:@"Bluetooth packet size is too small."]; return; }
  NSUInteger count = MIN(max - 1, self.packet.length - self.offset);
  uint8_t flag = self.offset + count == self.packet.length ? 2 : 1;
  NSMutableData *frame = [NSMutableData dataWithBytes:&flag length:1];
  [frame appendData:[self.packet subdataWithRange:NSMakeRange(self.offset, count)]];
  self.offset += count;
  [peer writeValue:frame forCharacteristic:ch type:CBCharacteristicWriteWithResponse];
}
- (void)peripheral:(CBPeripheral *)peer didUpdateValueForCharacteristic:(CBCharacteristic *)ch error:(NSError *)error {
  if (peer != self.peer || ch != self.receipt) return;
  if (!error && ch.value.length == 1 && ((const uint8_t *)ch.value.bytes)[0] == 0) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 2), dispatch_get_main_queue(), ^{
      if (peer == self.peer && ch == self.receipt) [peer readValueForCharacteristic:ch];
    });
    return;
  }
  if (error || ch.value.length < 29 || ch.value.length > 512) {
    [self finish:nil error:@"No verified Bluetooth receipt. Check transaction status before trying again."];
    return;
  }
  [self finish:[ch.value base64EncodedStringWithOptions:0] error:nil];
}
@end
