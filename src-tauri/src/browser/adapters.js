// Per-site DOM contracts. Only use the signed-in user's navigation, never authors in a feed.
// Opening login, changing media mode and the final publish click remain user actions.
({
  xhs: { idLabel:"小红书号", profileHosts:["www.xiaohongshu.com"],
    self: '.user-info a[href*="/user/profile/"],.creator-info a[href*="/user/profile/"],.user-info .user-id,.account-info .red-id',
    profile: /^\/user\/profile\/([a-z0-9]+)/i,
    root: '.publish-container,.publish-page,.publish-content-container,.upload-content,main:has(.c-tabs)',
    title: '.d-input input,input[placeholder*="标题"]',
    editor: '.tiptap[contenteditable=true],#post-textarea[contenteditable=true],.ql-editor[contenteditable=true]',
    file: 'input.upload-input,input[type=file][accept]',
    cards: '.data-card,.data-item,.indicator-item,.overview-item',
    result: '.publish-success,.success-container,.note-item,.note-card'
  },
  douyin: { idLabel:"抖音号", profileHosts:["www.douyin.com"],
    self: 'header .user-info a[href*="/user/"],[class*="accountInfo"] [class*="douyinId"],[class*="userInfo"] [class*="userId"],.account-info .douyin-id',
    profile: /^\/user\/([\w-]+)/,
    root: '[class*="publishContainer"],[class*="uploadContainer"],[class*="content-editor"],.publish-form,.upload-container',
    title: 'input[placeholder*="作品标题"],input[placeholder*="标题"]',
    editor: '.zone-container [contenteditable=true],[class*="editor"] [contenteditable=true],textarea[placeholder*="描述"]',
    file: 'input[type=file][accept]',
    cards: '[class*="indicatorItem"],[class*="dataCard"],.data-overview-item,.data-card',
    result: '[class*="publishSuccess"],[class*="videoItem"],.publish-success'
  },
  bilibili: { idLabel:"UID", profileHosts:["space.bilibili.com"],
    self: '.header-avatar a[href*="space.bilibili.com"],a.header-avatar-wrap,.user-info .uid,.user-avatar a[href*="space.bilibili.com"]',
    profile: /^\/(\d+)(?:\/|$)/,
    root: '.upload-v2-container,.video-upload-container,.upload-wrap,.upload-v2-step1,.upload-v2-step2',
    title: '.video-title input,.input-controller input[placeholder*="标题"]',
    editor: '.video-desc .ql-editor,.desc-v2-container [contenteditable=true],textarea[placeholder*="简介"]',
    file: '.bili-upload input[type=file],input[type=file][accept*="video"]',
    cards: '.data-card,.overview-item,.data-index-item,.data-stat-item',
    result: '.upload-success,.video-list-item,.article-item'
  },
  channels: { idLabel:"视频号",
    self: '.finder-user-info .finder-username,.account-info .finder-id,.weui-desktop-account__id',
    root: '.post-create,.post-create-page,.post-edit,.video-post-create,.post-form',
    title: 'input[placeholder*="短标题"]',
    editor: '.input-editor[contenteditable=true],.post-desc [contenteditable=true],textarea[placeholder*="描述"]',
    file: '.upload-area input[type=file],input[type=file][accept]',
    cards: '.weui-desktop-data-overview__item,.data-item,.metrics-item',
    result: '.post-success,.post-list-item,.weui-desktop-publish__item'
  },
  kuaishou: { idLabel:"快手号", profileHosts:["www.kuaishou.com"],
    self: '.user-info .kwai-id,.user-info .user-id,header a[href*="/profile/"]',
    profile: /^\/profile\/([\w-]+)/,
    root: '.publish-video,.publish-container,.video-upload,.publish-form',
    title: 'input[placeholder*="标题"]',
    editor: '.caption-editor[contenteditable=true],.ql-editor,textarea[placeholder*="描述"]',
    file: 'input[type=file][accept*="video"]',
    cards: '.data-card,.data-item,.overview-card',
    result: '.publish-success,.video-item'
  },
  weibo: {
    self: 'header a[href*="/u/"],nav a[aria-label="我的主页"],[role=navigation] a[title="我的主页"],[class*="Nav_wrap"] a[href*="/u/"]:has(img),[class*="Nav_item"] a[href*="/u/"]:has(img),a[class*="Nav_avatar"][href],a[title="我的主页"][href],.WB_global_nav .gn_name a[href],.user-info .uid',
    profile: /^\/(?:u\/)?(\d+)\/?$/,
    profileHosts:["weibo.com","www.weibo.com"],
    root: '[class*="Composer_main"],.woo-composer,.WB_publish',
    editor: 'textarea[class*="Form_input"],textarea[placeholder*="新鲜事"],textarea[placeholder*="想说"]',
    file: 'input[type=file][accept]',
    cards: '.data-card,.data-item,.trend-card',
    result: '[role=status],.publish-success'
  },
  zhihu: {
    self: '.AppHeader-profile a[href*="/people/"],.AppHeader-userInfo a[href*="/people/"],.CreatorProfile a[href*="/people/"]',
    profile: /^\/people\/([\w-]+)/,
    root: '.VideoUpload,.VideoUploadPage,.VideoEditor',
    title: 'input[placeholder*="标题"],textarea[placeholder*="标题"]',
    editor: '.public-DraftEditor-content[contenteditable=true],textarea[placeholder*="简介"]',
    file: 'input[type=file][accept*="video"]',
    cards: '.CreatorAnalytics-card,.DataCard,.CreatorHome-dataItem',
    result: '.VideoUpload-success,.CreatorContentItem'
  },
  youtube: { idLabel:"Channel ID", profileHosts:["www.youtube.com"],
    self: 'ytcp-navigation-drawer a[href*="/channel/"],#channel-name a[href*="/channel/"],ytcp-account-item-renderer[selected] a[href*="/channel/"]',
    profile: /^\/channel\/(UC[\w-]+)/,
    channelPath: true,
    root: 'ytcp-uploads-dialog,ytcp-video-upload-progress,ytcp-uploads-file-picker,ytcp-video-metadata-editor',
    title: '#title-textarea [contenteditable=true],#title-textarea #textbox',
    editor: '#description-textarea [contenteditable=true],#description-textarea #textbox',
    file: 'input[type=file]',
    cards: 'ytcp-analytics-metric,ytcp-metric-block,ytcp-channel-analytics-card .metric,ytcp-analytics-snapshot-metric',
    result: 'ytcp-video-share-dialog,ytcp-video-info #video-url,ytcp-video-row'
  },
  tiktok: {
    self: '[data-e2e="profile-icon"] a[href*="/@"],a[data-e2e="profile-icon"],[data-e2e="nav-profile"] a[href*="/@"],header [data-e2e="username"]',
    profile: /^\/@([\w.]+)/,
    root: '.upload-card,.upload-container,[data-e2e="upload-container"],[class*="UploadContainer"]',
    editor: '.public-DraftEditor-content[contenteditable=true],[data-e2e="caption-editor"] [contenteditable=true]',
    file: 'input[type=file][accept*="video"]',
    cards: '[data-e2e="analytics-card"],[class*="MetricCard"],[class*="OverviewItem"]',
    result: '[data-e2e="upload-success"],[data-e2e="video-card"]'
  },
  instagram: {
    self: 'nav a:has(img[alt*="profile picture"]),nav a:has(img[alt*="头像"]),[role=navigation] a:has(img[alt*="profile picture"])',
    profile: /^\/([\w.]+)\/?$/,
    root: '[role=dialog]',
    dialog: /创建新帖子|新帖子|Create new post|New post|Write a caption|添加说明/i,
    editor: '[contenteditable=true][aria-label*="caption" i],[contenteditable=true][aria-label*="说明"],textarea[placeholder*="caption" i]',
    file: 'input[type=file][accept]',
    cards: '[data-testid="insights-metric"],[role=listitem]',
    result: '[role=status],[role=dialog]'
  },
  x: {
    self: 'a[data-testid="AppTabBar_Profile_Link"],[data-testid="SideNav_AccountSwitcher_Button"] [dir=ltr]',
    profile: /^\/([\w]+)\/?$/,
    root: '[role=dialog]:has([data-testid="tweetTextarea_0"]),[data-testid="tweetComposer"]',
    editor: '[data-testid="tweetTextarea_0"][contenteditable=true]',
    file: 'input[data-testid="fileInput"]',
    cards: '[data-testid="analyticsMetric"],[data-testid="metricCard"]',
    result: '[data-testid="toast"],[role=status]'
  },
  facebook: {
    self: '[role=banner] a[aria-label="Your profile"],[role=navigation] a[aria-label="个人主页"],[role=banner] a[href*="profile.php?id="]',
    profile: /^\/([\w.]+)\/?$/,
    root: '[role=dialog]', dialog: /Create post|创建帖子|创建贴文|建立貼文/i,
    editor: '[contenteditable=true][role=textbox][data-lexical-editor=true]',
    file: 'input[type=file][accept]',
    cards: '[data-testid="insight-metric"],[role=listitem]',
    result: '[role=status],[role=alert]'
  },
  threads: {
    self: 'nav a[href^="/@"],[role=navigation] a[href^="/@"]',
    profile: /^\/@([\w.]+)/,
    root: '[role=dialog]', dialog: /New thread|新串文|新帖子|创建串文/i,
    editor: '[contenteditable=true][role=textbox]',
    file: 'input[type=file][accept]',
    cards: '[data-testid="metric"],[role=listitem]',
    result: '[role=status],[role=alert]'
  },
  linkedin: {
    self: 'a.global-nav__me[href*="/in/"],.profile-card-profile-picture-container a[href*="/in/"],a.profile-card-profile-picture-container',
    profile: /^\/in\/([\w-]+)/,
    root: '.share-box-v2,.share-creation-state,[role=dialog]:has(.share-box_actions)',
    editor: '.ql-editor[contenteditable=true],.mentions-texteditor__content[contenteditable=true]',
    file: 'input[type=file][accept]',
    cards: '.analytics-metric,.artdeco-card .metric,.analytics-card__metric',
    result: '.artdeco-toast-item,.share-box-success'
  }
})
