// Private XCB drawable -> low-delay VP8. No network, audio, input or file access.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <xcb/xcb.h>
#include <png.h>
#include <vpx/vpx_encoder.h>
#include <vpx/vp8cx.h>

#define WIDTH 540
#define HEIGHT 1170
#define FPS 12

extern int ARGBScale(const uint8_t*,int,int,int,uint8_t*,int,int,int,int);
extern int ARGBToI420(const uint8_t*,int,uint8_t*,int,uint8_t*,int,uint8_t*,int,int,int);

typedef struct {
    xcb_connection_t *conn;
    uint32_t drawable;
    int x,y,w,h;
    vpx_codec_ctx_t ctx;
    vpx_image_t *img;
    int init;
    uint8_t argb[WIDTH*HEIGHT*4];
} Session;

void close_session(Session *s) {
    if (!s) return;
    if (s->init) vpx_codec_destroy(&s->ctx);
    if (s->img) vpx_img_free(s->img);
    if (s->conn) xcb_disconnect(s->conn);
    free(s);
}

static xcb_get_image_reply_t *read_rect(Session *s) {
    if (xcb_connection_has_error(s->conn)) return NULL;
    xcb_get_image_cookie_t req=xcb_get_image(s->conn,XCB_IMAGE_FORMAT_Z_PIXMAP,
        s->drawable,s->x,s->y,s->w,s->h,0xffffffffu);
    xcb_get_image_reply_t *reply=xcb_get_image_reply(s->conn,req,NULL);
    if (!reply || reply->depth!=24 || xcb_get_image_data_length(reply)!=s->w*s->h*4) {
        free(reply); return NULL;
    }
    return reply;
}

Session *open_session(uint32_t drawable,int x,int y,int w,int h) {
    if (!drawable || x<0 || x>900 || y<0 || y>1800 || w<320 || w>900 ||
        h<684 || h>1800 || abs(w*13-h*6)>32) return NULL;
    Session *s=calloc(1,sizeof(*s));
    if (!s) return NULL;
    s->conn=xcb_connect(NULL,NULL);
    s->drawable=drawable;s->x=x;s->y=y;s->w=w;s->h=h;
    if (!s->conn || xcb_connection_has_error(s->conn)) goto fail;
    vpx_codec_enc_cfg_t cfg;
    if (vpx_codec_enc_config_default(vpx_codec_vp8_cx(),&cfg,0)) goto fail;
    cfg.g_w=WIDTH;cfg.g_h=HEIGHT;
    cfg.g_timebase.num=1;cfg.g_timebase.den=FPS;
    cfg.g_threads=2;cfg.g_lag_in_frames=0;
    cfg.rc_target_bitrate=950;cfg.rc_end_usage=VPX_CBR;
    cfg.rc_dropframe_thresh=0;
    cfg.kf_mode=VPX_KF_AUTO;cfg.kf_max_dist=FPS;
    if (vpx_codec_enc_init(&s->ctx,vpx_codec_vp8_cx(),&cfg,0)) goto fail;
    s->init=1;
    if (vpx_codec_control(&s->ctx,VP8E_SET_CPUUSED,12)) goto fail;
    s->img=vpx_img_alloc(NULL,VPX_IMG_FMT_I420,WIDTH,HEIGHT,32);
    if (!s->img) goto fail;
    return s;
fail:
    close_session(s);return NULL;
}

static int scale(Session *s) {
    xcb_get_image_reply_t *r=read_rect(s);
    if (!r) return -1;
    int ret=ARGBScale(xcb_get_image_data(r),s->w*4,s->w,s->h,s->argb,WIDTH*4,WIDTH,HEIGHT,2);
    free(r);
    return ret;
}

// Compare the client area against a single independently validated SDK PNG before transmission.
int compare_view(Session *s,const void *png,size_t size) {
    png_image p={0};
    p.version=PNG_IMAGE_VERSION;
    if(!png_image_begin_read_from_memory(&p,png,size)) return -1;
    int result=-1;
    uint8_t *original=NULL,*reference=NULL;
    if(p.width!=720 || p.height!=1560) goto finish;
    p.format=PNG_FORMAT_BGRA;
    original=malloc(PNG_IMAGE_SIZE(p));reference=malloc(WIDTH*HEIGHT*4);
    if (!original || !reference || !png_image_finish_read(&p,NULL,original,0,NULL)) goto finish;
    if (ARGBScale(original,720*4,720,1560,reference,WIDTH*4,WIDTH,HEIGHT,2) || scale(s)) goto finish;
    int strong=0,similar=0,wrong=0;
    for (int i=4*60*WIDTH;i<4*(HEIGHT-52)*WIDTH;i+=4) {
        int delta=abs((int)s->argb[i]-reference[i])+abs((int)s->argb[i+1]-reference[i+1])
            +abs((int)s->argb[i+2]-reference[i+2]);
        if (delta>140) wrong++;
        if ((int)reference[i]+reference[i+1]+reference[i+2]<560) {
            strong++;if(delta<115)similar++;
        }
    }
    if(strong>9000 && wrong<WIDTH*HEIGHT/25) result=100*similar/strong;
finish:
    free(original);free(reference);png_image_free(&p);return result;
}

int next_frame(Session *s,int seq,uint8_t *out,int limit,uint8_t *plane,int *key) {
    if (!s || !s->init || seq<1 || limit<1 || scale(s)) return -1;
    vpx_image_t *p=s->img;
    if(ARGBToI420(s->argb,WIDTH*4,p->planes[0],p->stride[0],p->planes[1],p->stride[1],
                  p->planes[2],p->stride[2],WIDTH,HEIGHT)) return -2;
    // Use a raw frame identity, not compressed packet equality, for input fencing.
    memcpy(plane,s->argb,sizeof(s->argb));
    if (vpx_codec_encode(&s->ctx,p,seq,1,seq==1 ? VPX_EFLAG_FORCE_KF : 0,VPX_DL_REALTIME)) return -3;
    vpx_codec_iter_t it=NULL;
    const vpx_codec_cx_pkt_t *pkt;
    while((pkt=vpx_codec_get_cx_data(&s->ctx,&it))) {
        if(pkt->kind!=VPX_CODEC_CX_FRAME_PKT)continue;
        size_t n=pkt->data.frame.sz;
        if (!n || n>(size_t)limit) return -4;
        *key=!!(pkt->data.frame.flags & VPX_FRAME_IS_KEY);
        memcpy(out,pkt->data.frame.buf,n);return (int)n;
    }
    return -5;
}
