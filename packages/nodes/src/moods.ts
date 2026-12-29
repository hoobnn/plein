/** 镜头情绪兼作配音语气指令。 */
export const EMOTIONS = [
  { id: 'plein/emotion-calm', title: '平静', template: '平静，呼吸均匀，语速舒缓，力度平稳' },
  { id: 'plein/emotion-warm', title: '温暖', template: '温暖，气息松弛，语速舒缓，尾音柔和' },
  { id: 'plein/emotion-happy', title: '开心', template: '开心，节奏轻快，重音跳跃，尾音上扬' },
  { id: 'plein/emotion-tense', title: '紧张', template: '紧张，呼吸短促发紧，语速微快，句间微顿' },
  { id: 'plein/emotion-sad', title: '悲伤', template: '悲伤，气息低沉绵长，语速放慢，停顿拉长' },
  { id: 'plein/emotion-angry', title: '愤怒', template: '愤怒，呼吸急促，重音有力，节奏紧凑' },
  { id: 'plein/emotion-afraid', title: '害怕', template: '害怕，呼吸浅促发颤，力度收弱，停顿犹疑' },
  { id: 'plein/emotion-mystery', title: '神秘', template: '神秘，压低声音，语速放慢，关键处停顿' },
  { id: 'plein/emotion-surprised', title: '惊讶', template: '惊讶，短促吸气，先顿后急，音调上扬' },
  { id: 'plein/emotion-lost', title: '失落', template: '失落，气息下沉，语速渐缓，尾音泄力变轻' },
  {
    id: 'plein/emotion-resolved',
    title: '坚定',
    template: '坚定，气息沉稳，节奏干脆，落字扎实有力',
  },
  {
    id: 'plein/emotion-romantic',
    title: '浪漫',
    template: '浪漫，呼吸轻柔舒展，语速温缓，停顿绵长',
  },
  { id: 'plein/emotion-restrained', title: '压抑', template: '压抑，呼吸克制，语速迟缓，收紧尾音' },
  { id: 'plein/emotion-funny', title: '幽默', template: '幽默，语气轻松，节奏跳跃，笑点前稍停' },
] as const
export const MUSIC_STYLES = [
  {
    id: 'plein/music-warm',
    title: '温暖治愈',
    template:
      '温暖柔润的钢琴与原声木吉他纯音乐，轻拍舒缓推进，音色疏朗留白，中频克制为对白留出空间',
  },
  {
    id: 'plein/music-comic',
    title: '轻松幽默',
    template:
      '轻快俏皮的拨弦与短促木管纯音乐，跳跃律动穿插停顿，织体轻薄疏密有致，留足人声对白空间',
  },
  {
    id: 'plein/music-suspense',
    title: '紧张悬疑',
    template:
      '低沉拉弦与细密低频脉冲纯音乐，节奏由疏渐密稳步收紧，声场沉在底层，为台词留出呼吸空隙',
  },
  {
    id: 'plein/music-sad',
    title: '伤感',
    template: '钢琴与大提琴的伤感纯音乐，低音轻柔，落键稀疏，长音消退后留白，给对白留出空间',
  },
  {
    id: 'plein/music-romance',
    title: '浪漫',
    template: '浪漫纯音乐，柔和弦乐铺底，清亮钢琴缓缓起伏，声部由简入丰，中频克制，适合衬托对白',
  },
  {
    id: 'plein/music-action',
    title: '热血',
    template: '热血纯音乐，厚重战鼓与明亮铜管交替，快节奏强拍层层加密，重拍之间为对白留白',
  },
  {
    id: 'plein/music-classic',
    title: '古风',
    template: '古风纯音乐，古筝与箫交替，琵琶偶作短促点缀，缓拍起落，余韵间为对白留白',
  },
  {
    id: 'plein/music-electronic',
    title: '科技电子',
    template:
      '冷冽合成器铺陈与利落电子脉冲纯音乐，中速节拍精准递进，声部由薄变密，干净留出人声空间',
  },
] as const
