"""Project-only entry under the supervised loopback sandbox; never use fixed demo on failure."""
import os
import sys

sys.path[:0] = ['/appkit/project', '/appkit/video', '/appkit']
import worker
from video_worker import stream, wake

if __name__ == '__main__':
    mode = os.environ['PREVIEW_MODE']
    worker.require(mode in ('project-video', 'project-start', 'warm'))
    if mode == 'warm':
        worker.warm_serve(prepare=wake)
    else:
        worker.project(os.environ['PREVIEW_DIGEST'], 0)
        if mode == 'project-video':
            worker.main(stream, wake)
        else:
            # Like VP8, keep only the freshly booted private HVD awake during
            # installation. Slow cold boots can put it to sleep before AA starts.
            worker.main(prepare=wake)
