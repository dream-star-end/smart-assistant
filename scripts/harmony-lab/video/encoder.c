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
    if (!reply || (reply->depth!=24 && reply->depth!=32) || xcb_get_image_data_length(reply)!=s->w*s->h*4) {
        free(reply); return NULL;
    }
    return reply;
}

Session *open_session(uint32_t drawable,int x,int y,int w,int h) {
    if (!drawable || x<0 || x>900 || y<0 || y>1800 || w<200 || w>900 ||
        h<433 || h>1800 || abs(w*13-h*6)>32) return NULL;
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


// Search inside an Emulator-owned drawable, never the root screen. Fit a
// scaled 6:13 viewport by sparse matching, then verify against the full PNG.
typedef struct { int x, y; const uint8_t *rgb; } Sample;
static int fit(const uint8_t *ref, const uint8_t *src, int w, int h, int *rect) {
    Sample dark[128], light[32];
    int nd=0, nl=0;
    for (int j=0; j<6000 && (nd<128 || nl<32); ++j) {
        int x=12+(j*233)%(WIDTH-24), y=64+(j*487)%(HEIGHT-128);
        const uint8_t *p=ref+4*(y*WIDTH+x);
        if (p[0]+p[1]+p[2]<560) {
            if (nd<128) dark[nd++]=(Sample){x,y,p};
        } else if (nl<32) light[nl++]=(Sample){x,y,p};
    }
    if (nd<48 || nl<12) return 0;
    int best=0, maxw=w<h*6/13?w:h*6/13;
    for (int step=4; step>=1; step/=2) {
        int width=rect[2], top=rect[1], left=rect[0];
        int start=step==4?maxw:width+step*3, end=step==4?maxw-110:width-step*3;
        for (int dw=start; dw>=end && dw>=200; dw-=step) {
            int dh=(dw*13+3)/6;
            if (dh>h || dw>w) continue;
            int y0=step==4?0:top-step*6, y1=step==4?h-dh:top+step*6;
            int x0=step==4?0:left-step*4, x1=step==4?w-dw:left+step*4;
            for (int y=y0; y<=y1; y+=step) {
                if (y<0 || y+dh>h) continue;
                for (int x=x0; x<=x1; x+=step) {
                    if (x<0 || x+dw>w) continue;
                    int score=0;
                    for (int i=0; i<nd+nl; ++i) {
                        Sample point=i<nd?dark[i]:light[i-nd];
                        int sx=x+((2*point.x+1)*dw)/(2*WIDTH);
                        int sy=y+((2*point.y+1)*dh)/(2*HEIGHT);
                        const uint8_t *a=src+4*(sy*w+sx), *b=point.rgb;
                        int diff=abs(a[0]-b[0])+abs(a[1]-b[1])+abs(a[2]-b[2]);
                        if (diff<160) score+=160-diff;
                    }
                    if (score>best) {
                        best=score;
                        rect[0]=x;rect[1]=y;rect[2]=dw;rect[3]=dh;
                    }
                }
            }
        }
        if (!best) return 0;
    }
    return 1;
}

// Compare the client area against a single independently validated SDK PNG before transmission.
int locate(uint32_t drawable,int w,int h,const void *png,size_t size,int *rect) {
    if (!drawable || w<200 || h<433 || w>900 || h>1800 || !rect) return -1;
    Session *s=calloc(1,sizeof(*s));
    if (!s) return -1;
    s->conn=xcb_connect(NULL,NULL);
    s->drawable=drawable;s->w=w;s->h=h;
    if (!s->conn || xcb_connection_has_error(s->conn)) {close_session(s);return -1;}
    png_image p={0};
    p.version=PNG_IMAGE_VERSION;
    if(!png_image_begin_read_from_memory(&p,png,size)) {close_session(s);return -1;}
    int result=-1;
    uint8_t *original=NULL,*reference=NULL;
    if(p.width!=720 || p.height!=1560) goto finish;
    p.format=PNG_FORMAT_BGRA;
    original=malloc(PNG_IMAGE_SIZE(p));reference=malloc(WIDTH*HEIGHT*4);
    if (!original || !reference || !png_image_finish_read(&p,NULL,original,0,NULL)) goto finish;
    if (ARGBScale(original,720*4,720,1560,reference,WIDTH*4,WIDTH,HEIGHT,2)) goto finish;
    xcb_get_image_reply_t *r=read_rect(s);
    if (!r) goto finish;
    int found=fit(reference,xcb_get_image_data(r),w,h,rect);
    free(r);
    if (!found) goto finish;
    s->x=rect[0];s->y=rect[1];s->w=rect[2];s->h=rect[3];
    if (scale(s)) goto finish;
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
    free(original);free(reference);png_image_free(&p);close_session(s);return result;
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
