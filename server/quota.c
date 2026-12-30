// Runs inside the verified transient unit and a private user/mount namespace.
// Only Bubblewrap's two submounts are visible to the workload.
#define _GNU_SOURCE
#define FUSE_USE_VERSION 35
#include <fuse3/fuse.h>
#include <errno.h>
#include <stdio.h>
#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

static int work, temp, readonly;
static uint64_t remaining, scratch = 32ULL << 20;
static volatile int *exhausted;

// Single-threaded, direct I/O. Do not refund truncations, unlinks or overwrites.
static int charge(int dir, uint64_t bytes) {
    if (dir == work && readonly) return -EROFS;
    if (bytes > remaining || (dir == temp && bytes > scratch)) {
        *exhausted = 1;
        return -ENOSPC;
    }
    remaining -= bytes;
    if (dir == temp) scratch -= bytes;
    return 0;
}

// Only regular files and directories exist in the input tree. No link,
// device, xattr, preallocation or copy-range operations are implemented.
static int base(const char **path) {
    const char *p = *path;
    if (!p || p[0]!='/' || (p[1]!='w' && p[1]!='t') || (p[2] && p[2]!='/')) return -1;
    const char *name = p[2] ? p+3 : ".";
    if (*name=='/' || !strcmp(name,"..") || !strncmp(name,"../",3) || strstr(name,"/../")
        || (strlen(name)>=3 && !strcmp(name+strlen(name)-3,"/.."))) return -1;
    *path = name;
    return p[1]=='w' ? work : temp;
}
#define BASE(p) int dir=base(&p); if(dir<0) return -EACCES
#define CHECK(x) do { int err=(x); if(err<0) return err; } while(0)
#define RESULT(x) ((x)<0 ? -errno : 0)

static int attrs(const char *p, struct stat *s, struct fuse_file_info *fi) {
    if (fi) return RESULT(fstat(fi->fh,s));
    if (!strcmp(p,"/")) return RESULT(fstat(temp,s));
    BASE(p);
    return RESULT(fstatat(dir,p,s,AT_SYMLINK_NOFOLLOW));
}
static int entries(const char *p, void *buf, fuse_fill_dir_t fill, off_t off,
                   struct fuse_file_info *fi, enum fuse_readdir_flags flags) {
    BASE(p);
    int fd=openat(dir,p,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if (fd<0) return -errno;
    DIR *d=fdopendir(fd);
    if (!d) { close(fd); return -EIO; }
    struct dirent *item;
    while ((item=readdir(d))) if (fill(buf,item->d_name,NULL,0,0)) break;
    closedir(d);
    return 0;
}
static int handle(const char *p, mode_t mode, struct fuse_file_info *fi, int create) {
    BASE(p);
    if (create) CHECK(charge(dir,4096));
    int flags=fi->flags & (O_ACCMODE|O_TRUNC|O_APPEND|O_EXCL|O_SYNC);
    if (dir==work && readonly && flags) return -EROFS;
    int fd=openat(dir,p,flags|O_CLOEXEC|O_NOFOLLOW|(create?O_CREAT:0),mode & 0777);
    if (fd<0) return -errno;
    fi->fh=fd;
    fi->direct_io=1;
    return 0;
}
static int existing(const char *p, struct fuse_file_info *fi) { return handle(p,0,fi,0); }
static int create(const char *p, mode_t mode, struct fuse_file_info *fi) { return handle(p,mode,fi,1); }
static int release(const char *p, struct fuse_file_info *fi) { return RESULT(close(fi->fh)); }
static int read_data(const char *p, char *buf, size_t n, off_t off, struct fuse_file_info *fi) {
    ssize_t r=pread(fi->fh,buf,n,off);
    return r<0 ? -errno : r;
}
static int write_data(const char *p, const char *buf, size_t n, off_t off, struct fuse_file_info *fi) {
    BASE(p);
    struct stat st;
    if (fstat(fi->fh,&st)) return -errno;
    CHECK(charge(dir,n+(off>st.st_size ? off-st.st_size : 0)));
    ssize_t r=pwrite(fi->fh,buf,n,off);
    if (r!=(ssize_t)n) *exhausted=1;
    return r<0 ? -errno : r;
}
static int resize(const char *p, off_t size, struct fuse_file_info *fi) {
    BASE(p);
    int fd=fi ? (int)fi->fh : openat(dir,p,O_WRONLY|O_NOFOLLOW|O_CLOEXEC);
    if (fd<0) return -errno;
    struct stat st;
    int err=RESULT(fstat(fd,&st));
    if (!err) err=charge(dir,size>st.st_size ? size-st.st_size : 0);
    if (!err) err=RESULT(ftruncate(fd,size));
    if (!fi) close(fd);
    return err;
}
static int make_dir(const char *p, mode_t m) { BASE(p); CHECK(charge(dir,4096)); return RESULT(mkdirat(dir,p,(m&0777)|0700)); }
static int remove_dir(const char *p) { BASE(p); return RESULT(unlinkat(dir,p,AT_REMOVEDIR)); }
static int remove_file(const char *p) { BASE(p); return RESULT(unlinkat(dir,p,0)); }
static int move(const char *p,const char *to,unsigned flags) {
    BASE(p);
    if (base(&to)!=dir) return -EXDEV;
    if (flags & ~RENAME_NOREPLACE) return -EINVAL;
    CHECK(charge(dir,4096));
    return RESULT(renameat2(dir,p,dir,to,flags));
}
static int perms(const char *p,mode_t m,struct fuse_file_info *fi) {
    BASE(p);
    struct stat st;
    if (fstatat(dir,p,&st,AT_SYMLINK_NOFOLLOW)) return -errno;
    if (S_ISDIR(st.st_mode) && (m&0700)!=0700) return -EPERM;
    return RESULT(fchmodat(dir,p,m&0777,0));
}
static int times(const char *p,const struct timespec ts[2],struct fuse_file_info *fi) {
    BASE(p); return RESULT(utimensat(dir,p,ts,AT_SYMLINK_NOFOLLOW));
}
static int sync_data(const char *p,int data,struct fuse_file_info *fi) { return RESULT(fsync(fi->fh)); }
static struct fuse_operations ops={
    .getattr=attrs,.readdir=entries,.open=existing,.create=create,.release=release,
    .read=read_data,.write=write_data,.truncate=resize,.mkdir=make_dir,.rmdir=remove_dir,
    .unlink=remove_file,.rename=move,.chmod=perms,.utimens=times,.fsync=sync_data
};

int main(int argc,char **argv) {
    if (argc<8 || !getuid()) return 125;
    work=open(argv[1],O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    temp=open(argv[2],O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    readonly=!strcmp(argv[4],"read");
    remaining=strtoull(argv[5],NULL,10);
    if (work<0 || temp<0 || !remaining || remaining>(512ULL<<20)) return 125;
    exhausted=mmap(NULL,sizeof(int),PROT_READ|PROT_WRITE,MAP_ANONYMOUS|MAP_SHARED,-1,0);
    if (exhausted==MAP_FAILED) return 125;
    char *args[]={"flo","-o","default_permissions,attr_timeout=0,entry_timeout=0,negative_timeout=0",NULL};
    struct fuse_args config=FUSE_ARGS_INIT(3,args);
    struct fuse *fs=fuse_new(&config,&ops,sizeof(ops),NULL);
    if (!fs || fuse_mount(fs,argv[3])) return 125;
    pid_t daemon=fork();
    if (daemon<0) return 125;
    if (!daemon) { signal(SIGXFSZ,SIG_IGN); _exit(fuse_loop(fs)!=0); }
    pid_t child=fork();
    if (child<0) return 125;
    if (!child) {
        if (prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)) _exit(125);
        execv("/usr/bin/bwrap",argv+7);
        _exit(125);
    }
    int status;
    if (waitpid(-1,&status,0)!=child || !WIFEXITED(status)) return 125;
    int loop_status;
    if (umount2(argv[3],MNT_DETACH) || waitpid(daemon,&loop_status,0)!=daemon
        || !WIFEXITED(loop_status) || WEXITSTATUS(loop_status)) return 125;
    int fd=open(argv[6],O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
    if (fd<0 || write(fd,*exhausted?"full":"done",4)!=4 || close(fd)) return 125;
    return WEXITSTATUS(status);
}
