package com.loop.mobile

import android.app.Activity
import android.content.ContentUris
import android.graphics.Bitmap
import android.util.Size
import android.util.Base64
import java.io.ByteArrayOutputStream
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.Toast
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread

// Stage explicit content grants only. The user confirms the destination inside Loop.
@Suppress("DEPRECATION")
fun stageShares(activity: Activity, intent: Intent) {
    val uris = when(intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
        else -> return
    }
    val resolver = activity.contentResolver
    thread {
        for (uri in uris.distinct().take(30)) {
            if (uri.scheme != "content" || uri.authority == activity.packageName + ".fileprovider") continue
            val id = UUID.randomUUID().toString().replace("-", "")
            val root = File(activity.applicationInfo.dataDir, "loop-shared")
            val stage = File(root, "."+id)
            try {
                val name = resolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use {
                    if (it.moveToFirst()) it.getString(0) else null
                } ?: "share-"+id
                require(name.isNotBlank() && !name.startsWith(".") && !name.contains('/') && !name.contains('\\'))
                check(stage.mkdirs())
                resolver.openInputStream(uri)!!.use { input ->
                    File(stage,name).outputStream().use { out ->
                        val buf = ByteArray(131072)
                        var total = 0L
                        while(true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            total += n
                            require(total <= 8589934592L)
                            out.write(buf,0,n)
                        }
                    }
                }
                check(stage.renameTo(File(root,id)))
            } catch (_: Exception) {
                stage.deleteRecursively()
                activity.runOnUiThread { Toast.makeText(activity,"无法读取分享的文件",Toast.LENGTH_SHORT).show() }
            }
        }
    }
}

@InvokeArg
class PublishArgs {
    lateinit var id: String
    lateinit var name: String
}

@InvokeArg
class GalleryArgs {
    lateinit var key: String
    var id: String = ""
}

@TauriPlugin(permissions = [
    Permission(alias="legacy", strings=["android.permission.READ_EXTERNAL_STORAGE"]),
    Permission(alias="media", strings=["android.permission.READ_MEDIA_IMAGES","android.permission.READ_MEDIA_VIDEO"]),
    Permission(alias="selected", strings=["android.permission.READ_MEDIA_IMAGES","android.permission.READ_MEDIA_VIDEO","android.permission.READ_MEDIA_VISUAL_USER_SELECTED"])
])
class LoopMediaPlugin(private val activity: Activity): Plugin(activity) {
    private val offers = java.util.concurrent.ConcurrentHashMap<String,Pair<Uri,String>>()

    @Command
    fun library(invoke: Invoke) {
        val alias = when {
            Build.VERSION.SDK_INT >= 34 -> "selected"
            Build.VERSION.SDK_INT >= 33 -> "media"
            else -> "legacy"
        }
        activity.runOnUiThread { requestPermissionForAlias(alias, invoke, "authorizedGallery") }
    }

    @PermissionCallback
    fun authorizedGallery(invoke: Invoke) {
        thread {
            try {
                val rows=mutableListOf<Map<String,Any>>()
                val next=mutableMapOf<String,Pair<Uri,String>>()
                for(video in listOf(false,true)) {
                    val uri=if (video) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                    val fields=mutableListOf("_id","_display_name","_size","date_added")
                    if(video)fields.add("duration")
                    try {
                        activity.contentResolver.query(uri,fields.toTypedArray(),null,null,"date_added DESC")?.use { c ->
                            var count=0
                            while(count<100 && c.moveToNext()) {
                                val name=c.getString(1) ?: continue
                                if(name.isBlank() || name.startsWith(".") || File(name).name!=name || c.getLong(2) !in 1L..8589934592L)continue
                                val key=UUID.randomUUID().toString()
                                next[key]=ContentUris.withAppendedId(uri,c.getLong(0)) to name
                                rows.add(mapOf("name" to name,"key" to key,"video" to video,"size" to c.getLong(2),
                                    "modified" to c.getLong(3),"duration" to if(video)c.getLong(4) else 0L))
                                count++
                            }
                        }
                    } catch (_:SecurityException) { /* The user may allow just one category. */ }
                }
                offers.clear()
                offers.putAll(next)
                invoke.resolveObject(rows.sortedByDescending { it["modified"] as Long }.take(100))
            } catch(e:Exception) { invoke.reject(e.message ?: "无法打开相册") }
        }
    }

    @Command
    fun cover(invoke: Invoke) {
        val a=invoke.parseArgs(GalleryArgs::class.java)
        thread {
            try {
                val (uri,_)=offers[a.key] ?: error("已过期")
                if(Build.VERSION.SDK_INT<29) error("请共享选片")
                val image=activity.contentResolver.loadThumbnail(uri,Size(300,300),null)
                val out=ByteArrayOutputStream()
                image.compress(Bitmap.CompressFormat.JPEG,72,out)
                image.recycle()
                invoke.resolveObject(mapOf("poster" to Base64.encodeToString(out.toByteArray(),Base64.NO_WRAP)))
            } catch(e:Exception) { invoke.reject(e.message ?: "无法预览") }
        }
    }

    @Command
    fun stage(invoke: Invoke) {
        val a=invoke.parseArgs(GalleryArgs::class.java)
        thread {
            try {
                val (uri,name)=offers[a.key] ?: error("已过期")
                require(a.id.matches(Regex("[0-9a-f]{32}")))
                val dir=File(activity.applicationInfo.dataDir,"loop-native/"+a.id)
                check(dir.mkdirs())
                val output=File(dir,name)
                activity.contentResolver.openInputStream(uri)!!.use { input -> output.outputStream().use { input.copyTo(it) } }
                invoke.resolveObject(mapOf("name" to name, "size" to output.length()))
            }catch(e:Exception){invoke.reject(e.message ?: "无法取得原件")}
        }
    }

    @Command
    fun publish(invoke: Invoke) {
        val args=invoke.parseArgs(PublishArgs::class.java)
        thread {
            try {
                require(args.id.matches(Regex("[0-9a-f]{32}")))
                require(args.name == File(args.name).name && !args.name.startsWith("."))
                val src = File(activity.applicationInfo.dataDir,"loop-downloads/"+args.id)
                if (Build.VERSION.SDK_INT >= 29) {
                    val resolver=activity.contentResolver
                    val mime=MimeTypeMap.getSingleton().getMimeTypeFromExtension(File(args.name).extension.lowercase()) ?: "application/octet-stream"
                    val (collection,path) = when {
                        mime.startsWith("image/") -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI to "Pictures/Loop"
                        mime.startsWith("video/") -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI to "Movies/Loop"
                        else -> MediaStore.Downloads.EXTERNAL_CONTENT_URI to "Download/Loop"
                    }
                    val values=ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME,args.name)
                        put(MediaStore.MediaColumns.MIME_TYPE,mime)
                        put(MediaStore.MediaColumns.RELATIVE_PATH,path)
                        put(MediaStore.MediaColumns.IS_PENDING,1)
                    }
                    val dest=resolver.insert(collection,values) ?: error("无法创建文件")
                    try {
                        resolver.openOutputStream(dest)!!.use { out -> src.inputStream().use { it.copyTo(out) } }
                        values.clear()
                        values.put(MediaStore.MediaColumns.IS_PENDING,0)
                        check(resolver.update(dest,values,null,null)>0)
                    } catch (e:Exception) {
                        resolver.delete(dest,null,null)
                        throw e
                    }
                } else {
                    val dir=activity.getExternalFilesDir("Download/Loop") ?: error("存储不可用")
                    src.copyTo(File(dir,args.id.take(8)+"-"+args.name))
                }
                invoke.resolve()
            } catch(e:Exception) { invoke.reject(e.message ?: "保存失败") }
        }
    }
}
