#import <Foundation/Foundation.h>
#import <Photos/Photos.h>

// Called on a worker thread after an explicit save. Use add-only access.
int loop_save_photo(const char *path, const char *name, int video) {
    @autoreleasepool {
        if (@available(iOS 14, *)) {
            NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
            NSString *filename = [NSString stringWithUTF8String:name];
            dispatch_semaphore_t gate = dispatch_semaphore_create(0);
            __block BOOL ok = NO;
            [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelAddOnly handler:^(PHAuthorizationStatus status) {
                if (status != PHAuthorizationStatusAuthorized && status != PHAuthorizationStatusLimited) {
                    dispatch_semaphore_signal(gate);
                    return;
                }
                [[PHPhotoLibrary sharedPhotoLibrary] performChanges:^{
                    PHAssetCreationRequest *r = [PHAssetCreationRequest creationRequestForAsset];
                    PHAssetResourceCreationOptions *opts = [PHAssetResourceCreationOptions new];
                    opts.originalFilename = filename;
                    [r addResourceWithType:video ? PHAssetResourceTypeVideo : PHAssetResourceTypePhoto fileURL:url options:opts];
                } completionHandler:^(BOOL success, NSError *error) {
                    ok = success;
                    dispatch_semaphore_signal(gate);
                }];
            }];
            dispatch_semaphore_wait(gate, DISPATCH_TIME_FOREVER);
            return ok ? 1 : 0;
        }
        return 0;
    }
}

// Move only fully staged, user-selected items from the optional Share Extension.
void loop_import_shared(const char *dir) {
    @autoreleasepool {
        NSFileManager *fs = NSFileManager.defaultManager;
        NSURL *group = [fs containerURLForSecurityApplicationGroupIdentifier:@"group.com.loop.mobile"];
        if (!group) return;
        NSURL *inbox = [group URLByAppendingPathComponent:@"LoopIncoming" isDirectory:YES];
        NSURL *destination = [NSURL fileURLWithPath:[NSString stringWithUTF8String:dir] isDirectory:YES];
        for (NSURL *item in [fs contentsOfDirectoryAtURL:inbox includingPropertiesForKeys:nil options:NSDirectoryEnumerationSkipsHiddenFiles error:nil]) {
            NSString *key = item.lastPathComponent;
            if (key.length == 32) {
                [fs moveItemAtURL:item toURL:[destination URLByAppendingPathComponent:key isDirectory:YES] error:nil];
            }
        }
    }
}

#import <UIKit/UIKit.h>
#import <string.h>
#import <stdlib.h>

static PHAssetResource *original(PHAsset *asset) {
    PHAssetResourceType type = asset.mediaType == PHAssetMediaTypeVideo ? PHAssetResourceTypeVideo : PHAssetResourceTypePhoto;
    for (PHAssetResource *r in [PHAssetResource assetResourcesForAsset:asset]) {
        if (r.type == type) return r;
    }
    return nil;
}

// The caller is a blocking worker. PhotoKit respects the system's limited-library selection.
static id gallery(NSDictionary *request) {
    NSString *op = request[@"op"];
    if ([op isEqual:@"library"]) {
        dispatch_semaphore_t gate = dispatch_semaphore_create(0);
        __block BOOL allowed = NO;
        if (@available(iOS 14, *)) {
            [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelReadWrite handler:^(PHAuthorizationStatus status) {
                allowed = status == PHAuthorizationStatusLimited || status == PHAuthorizationStatusAuthorized;
                dispatch_semaphore_signal(gate);
            }];
        } else {
            [PHPhotoLibrary requestAuthorization:^(PHAuthorizationStatus status) {
                allowed = status == PHAuthorizationStatusAuthorized;
                dispatch_semaphore_signal(gate);
            }];
        }
        dispatch_semaphore_wait(gate, DISPATCH_TIME_FOREVER);
        if (!allowed) return nil;
        PHFetchOptions *options = [PHFetchOptions new];
        options.fetchLimit = 100;
        options.predicate = [NSPredicate predicateWithFormat:@"mediaType == %d OR mediaType == %d",
            (int)PHAssetMediaTypeImage, (int)PHAssetMediaTypeVideo];
        options.sortDescriptors = @[[NSSortDescriptor sortDescriptorWithKey:@"creationDate" ascending:NO]];
        NSMutableArray *items = [NSMutableArray array];
        for (PHAsset *asset in [PHAsset fetchAssetsWithOptions:options]) {
            PHAssetResource *resource = original(asset);
            if (!resource || !resource.originalFilename.length) continue;
            [items addObject:@{@"key":asset.localIdentifier,@"name":resource.originalFilename.lastPathComponent,
                @"modified":@((long long)MAX(0, asset.creationDate.timeIntervalSince1970)),
                @"duration":@((long long)(asset.duration*1000)),@"video":@(asset.mediaType == PHAssetMediaTypeVideo)}];
        }
        return items;
    }
    NSString *key = request[@"key"];
    if (![key isKindOfClass:NSString.class]) return nil;
    PHAsset *asset = [PHAsset fetchAssetsWithLocalIdentifiers:@[key] options:nil].firstObject;
    if (!asset) return nil;
    if ([op isEqual:@"cover"]) {
        PHImageRequestOptions *options = [PHImageRequestOptions new];
        options.synchronous = YES;
        options.networkAccessAllowed = NO;
        options.deliveryMode = PHImageRequestOptionsDeliveryModeHighQualityFormat;
        options.resizeMode = PHImageRequestOptionsResizeModeExact;
        __block NSData *jpg = nil;
        [PHImageManager.defaultManager requestImageForAsset:asset targetSize:CGSizeMake(320,320)
            contentMode:PHImageContentModeAspectFit options:options resultHandler:^(UIImage *img, NSDictionary *info) {
                if (img) jpg = UIImageJPEGRepresentation(img,0.75);
            }];
        return @{@"poster":jpg ? [jpg base64EncodedStringWithOptions:0] : @""};
    }
    if (![op isEqual:@"stage"]) return nil;
    PHAssetResource *resource = original(asset);
    NSString *name=resource.originalFilename.lastPathComponent;
    if (!name.length || [name hasPrefix:@"."]) return nil;
    NSString *dir = [request[@"dir"] stringByAppendingPathComponent:request[@"id"]];
    NSFileManager *fs = NSFileManager.defaultManager;
    if (![fs createDirectoryAtPath:dir withIntermediateDirectories:NO attributes:nil error:nil]) return nil;
    NSString *path = [dir stringByAppendingPathComponent:name];
    PHAssetResourceRequestOptions *options = [PHAssetResourceRequestOptions new];
    options.networkAccessAllowed = YES;
    dispatch_semaphore_t gate = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    [PHAssetResourceManager.defaultManager writeDataForAssetResource:resource toFile:[NSURL fileURLWithPath:path]
        options:options completionHandler:^(NSError *error) {
            ok = error == nil;
            dispatch_semaphore_signal(gate);
        }];
    dispatch_semaphore_wait(gate, DISPATCH_TIME_FOREVER);
    if (!ok) { [fs removeItemAtPath:dir error:nil]; return nil; }
    return @{@"name":name,@"size":@([fs attributesOfItemAtPath:path error:nil].fileSize)};
}
char *loop_gallery(const char *request) {
    @autoreleasepool {
        NSData *raw = [NSData dataWithBytes:request length:strlen(request)];
        id value = gallery([NSJSONSerialization JSONObjectWithData:raw options:0 error:nil]);
        if (!value) return NULL;
        NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return json ? strdup(json.UTF8String) : NULL;
    }
}
void loop_gallery_free(char *value) { free(value); }
