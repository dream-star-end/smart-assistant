"""Project-only entry under the supervised loopback sandbox; never use fixed demo on failure."""
import os
import sys

sys.path[:0] = ['/appkit/project', '/appkit/video', '/appkit']
import worker
from video_worker import stream, wake

if __name__ == '__main__':
    mode = os.environ['PREVIEW_MODE']
    worker.require(mode in ('project-video', 'project-start'))
    worker.project(os.environ['PREVIEW_DIGEST'], 0)
    if mode == 'project-video':
        worker.main(stream, wake)
    else:
        worker.main()
