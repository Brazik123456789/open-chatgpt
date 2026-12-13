#define _GNU_SOURCE
#include "owned-supervisor-protocol.h"
#include "owned-clock.h"
#ifdef __linux__
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/vfs.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <sys/syscall.h>
#include <sys/resource.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <signal.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <limits.h>
#include <time.h>
#ifndef __WALL
#define __WALL 0x40000000
#endif
_Static_assert(sizeof(struct own_registration)==OWN_REGISTRATION_SIZE,"registration ABI");
static int ipc=3, executable=4, dirfd=-1, guard=-1, slot=-1;
static uint32_t incoming=0,outgoing=0;
static struct own_registration registration;
static const char *identity,*transient,*lifetime;
static struct stat guard_identity,directory_identity;
static int registered=0,begun=0,stopping=0,committed=0,eof_seen=0,failed_sent=0,late=0,authority_lost=0;
static pid_t chrome=-1;
static int chrome_pidfd=-1;
static uint64_t expiry=0,hard_deadline=0,hard_monotonic=0,stop_deadline=0,stop_budget=0;
static char epoch_root[PATH_MAX];
static unsigned char input[OWN_HEADER+OWN_MAX_PAYLOAD];
static size_t input_size=0;
static uint64_t now_ms(void){
  struct timespec t;
  if(clock_gettime(CLOCK_REALTIME,&t))return UINT64_MAX;
  return (uint64_t)t.tv_sec*1000u+(uint64_t)t.tv_nsec/1000000u;
}
static uint64_t monotonic_ms(void){
  struct timespec t;
  if(clock_gettime(CLOCK_MONOTONIC,&t))return UINT64_MAX;
  return (uint64_t)t.tv_sec*1000u+(uint64_t)t.tv_nsec/1000000u;
}
static int write_all(int fd,const void *data,size_t length){
  const unsigned char *p=data;
  while(length){
    ssize_t n=write(fd,p,length);
    if(n<0&&errno==EINTR)continue;
    if(n<=0)return -1;
    p+=n;
    length-=(size_t)n;
  }
  return 0;
}
static int emit(unsigned type,const void *payload,size_t length){
  uint32_t h[4]={
    htonl(OWN_MAGIC),htonl((OWN_PROTOCOL<<16)|type),htonl((uint32_t)length),htonl(++outgoing)
  }
  ;
  if(eof_seen)return -1;
  if(write_all(ipc,h,sizeof h)||write_all(ipc,payload,length)){
    eof_seen=1;
    return -1;
  }
  return 0;
}
static void failure(void){
  if(!failed_sent){
    failed_sent=1;
    emit(OWN_FAILED,NULL,0);
  }
}
static int private_regular(int fd){
  struct stat s;
  return !fstat(fd,&s)&&S_ISREG(s.st_mode)&&s.st_uid==getuid()&&(s.st_mode&0777)==0600&&s.st_nlink==1;
}
/* Explicit local durable recipe only. NFS/SMB/unknown filesystem semantics
 * cannot be inferred from successful flock or an empty owner directory. */
static int local_filesystem(int fd){
  struct statfs fs;
  if(fstatfs(fd,&fs))return 0;
  return (unsigned long)fs.f_type==0xef53UL||(unsigned long)fs.f_type==0x58465342UL||(unsigned long)fs.f_type==0x9123683eUL;
}
static int private_directory(int fd){
  struct stat s;
  return !fstat(fd,&s)&&S_ISDIR(s.st_mode)&&s.st_uid==getuid()&&(s.st_mode&0777)==0700;
}
static int field(const char *p,size_t n){
  const char *zero=memchr(p,0,n);
  if(!zero||zero==p)return 0;
  for(const char *q=zero;q<p+n;q++)if(*q)return 0;
  return 1;
}
static int hexfield(const char *p,size_t n){
  if(!field(p,n)||strlen(p)!=n-1)return 0;
  for(size_t i=0;i<n-1;i++)if(!((p[i]>='a'&&p[i]<='f')||(p[i]>='0'&&p[i]<='9')))return 0;
  return 1;
}
static int decimal(const char *p,size_t n,uint64_t *value){
  if(!field(p,n))return 0;
  uint64_t x=0;
  for(size_t i=0;p[i];i++){
    if(p[i]<'0'||p[i]>'9'||x>(UINT64_MAX-(unsigned)(p[i]-'0'))/10)return 0;
    x=x*10+(unsigned)(p[i]-'0');
  }
  *value=x;
  return 1;
}
static int valid_epoch(const char *s){
  if(strlen(s)!=36)return 0;
  for(int i=0;i<36;i++){
    if(i==8||i==13||i==18||i==23){
      if(s[i]!='-')return 0;
    }
    else if(!((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f')))return 0;
  }
  return 1;
}
static int read_children(pid_t *children,size_t *count){
  int fd=open("/proc/thread-self/children",O_RDONLY|O_CLOEXEC|O_NOFOLLOW);
  if(fd<0)return -1;
  char bytes[65536];
  ssize_t n=read(fd,bytes,sizeof(bytes)-1);
  close(fd);
  if(n<0||n==(ssize_t)sizeof(bytes)-1)return -1;
  bytes[n]=0;
  *count=0;
  char *cursor=bytes;
  while(*cursor){
    while(*cursor==' '||*cursor=='\n')cursor++;
    if(!*cursor)break;
    errno=0;
    char *end;
    long pid=strtol(cursor,&end,10);
    if(errno||end==cursor||pid<=0||pid>INT_MAX||(*end&&*end!=' '&&*end!='\n')||*count>=4096)return -1;
    children[(*count)++]=(pid_t)pid;
    cursor=end;
  }
  return 0;
}
/* Relationship is checked on the opened pidfd before every signal. An exited
 * but unreaped child is collected by the sole wait owner, never signalled. */
static int signal_child(pid_t pid,int signal_number){
  int fd=(int)syscall(SYS_pidfd_open,pid,0);
  if(fd<0)return errno==ESRCH?0:-1;
  siginfo_t info;
  memset(&info,0,sizeof info);
  int result=waitid(P_PIDFD,(id_t)fd,&info,WEXITED|WNOHANG|WNOWAIT|__WALL);
  if(result<0){
    int saved=errno;
    close(fd);
    return saved==ESRCH?0:-1;
  }
  if(info.si_pid==0&&syscall(SYS_pidfd_send_signal,fd,signal_number,NULL,0)<0&&errno!=ESRCH){
    close(fd);
    return -1;
  }
  close(fd);
  return 0;
}
static int reap(void){
  for(;;){
    int status;
    pid_t got=waitpid(-1,&status,WNOHANG|__WALL);
    if(got>0)continue;
    if(got==0)return 0;
    if(errno==EINTR)continue;
    return errno==ECHILD?1:-1;
  }
}
static void refresh_stop_deadline(void){
  uint64_t wall=now_ms(),mono=monotonic_ms();
  if(hard_deadline)hard_monotonic=own_shorten_cap(hard_monotonic,hard_deadline,wall,mono);
  stop_deadline=own_clip_stop(stop_deadline,stop_budget,hard_monotonic,hard_deadline,wall,mono);
  late=own_sticky_miss(late,stop_deadline,hard_monotonic,hard_deadline,wall,mono);
}
static void start_stop(void){
  stopping=1;
  refresh_stop_deadline();
}
static int terminal(void){
  if(slot<0)return -1;
  refresh_stop_deadline();
  unsigned char missed=(unsigned char)(late?1:0);
  if(lseek(slot,0,SEEK_SET)<0||write_all(slot,OWN_TERMINAL_HEADER,strlen(OWN_TERMINAL_HEADER))||write_all(slot,&registration,sizeof registration)||write_all(slot,OWN_TERMINAL_STATE,strlen(OWN_TERMINAL_STATE))||write_all(slot,&missed,1)||fsync(slot))return -1;
  if(write_all(slot,OWN_TERMINAL_COMMIT,strlen(OWN_TERMINAL_COMMIT))||fsync(slot))return -1;
  committed=1;
  return emit(OWN_STOPPED,&missed,1);
}
static int acquire_guard(void){
  dirfd=open(identity,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  if(dirfd<0||!private_directory(dirfd)||!local_filesystem(dirfd))return -1;
  int fresh=0;
  guard=openat(dirfd,"authority.lock",O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
  if(guard<0){
    if(errno!=EEXIST)return -1;
    guard=openat(dirfd,"authority.lock",O_RDWR|O_NOFOLLOW|O_CLOEXEC);
  }
  else fresh=1;
  if(guard<0||!private_regular(guard)||flock(guard,LOCK_EX|LOCK_NB))return -1;
  struct stat s;
  if(fstat(guard,&s))return -1;
  if(fresh){
    if(s.st_size!=0||write_all(guard,OWN_GUARD_HEADER,strlen(OWN_GUARD_HEADER))||fsync(guard)||fsync(dirfd))return -1;
  }
  else{
    char value[sizeof(OWN_GUARD_HEADER)];
    if(s.st_size!=(off_t)strlen(OWN_GUARD_HEADER)||pread(guard,value,strlen(OWN_GUARD_HEADER),0)!=(ssize_t)strlen(OWN_GUARD_HEADER)||memcmp(value,OWN_GUARD_HEADER,strlen(OWN_GUARD_HEADER)))return -1;
  }
  return 0;
}
static int guard_valid(void){
  struct stat path,root;
  if(fstatat(dirfd,"authority.lock",&path,AT_SYMLINK_NOFOLLOW)||lstat(identity,&root))return 0;
  return S_ISREG(path.st_mode)&&path.st_nlink==1&&path.st_uid==getuid()&&(path.st_mode&0777)==0600&&path.st_dev==guard_identity.st_dev&&path.st_ino==guard_identity.st_ino&&S_ISDIR(root.st_mode)&&root.st_uid==getuid()&&(root.st_mode&0777)==0700&&root.st_dev==directory_identity.st_dev&&root.st_ino==directory_identity.st_ino;
}
static int initialize(void){
  struct sigaction action;
  memset(&action,0,sizeof action);
  action.sa_handler=SIG_DFL;
  if(sigemptyset(&action.sa_mask)||sigaction(SIGCHLD,&action,NULL)||prctl(PR_SET_CHILD_SUBREAPER,1,0,0,0))return -1;
  int subreaper=0;
  if(prctl(PR_GET_CHILD_SUBREAPER,&subreaper,0,0,0)||subreaper!=1)return -1;
  int self=(int)syscall(SYS_pidfd_open,getpid(),0);
  if(self<0)return -1;
  siginfo_t info;
  memset(&info,0,sizeof info);
  int result=waitid(P_PIDFD,(id_t)self,&info,WEXITED|WNOHANG|WNOWAIT|__WALL);
  int saved=errno;
  if(result!=-1||saved!=ECHILD||syscall(SYS_pidfd_send_signal,self,0,NULL,0)){
    close(self);
    return -1;
  }
  close(self);
  pid_t children[4096];
  size_t count;
  if(read_children(children,&count)||count||reap()!=1)return -1;
  return 0;
}
static int register_slot(const unsigned char *payload,size_t size){
  if(registered||begun||size!=sizeof registration)return -1;
  memcpy(&registration,payload,sizeof registration);
  uint64_t dev,ino,generation;
  if(!field(registration.epoch,sizeof registration.epoch)||!valid_epoch(registration.epoch)||!decimal(registration.generation,sizeof registration.generation,&generation)||!generation||!hexfield(registration.nonce,sizeof registration.nonce)||!hexfield(registration.binding,sizeof registration.binding)||!hexfield(registration.inventory,sizeof registration.inventory)||!hexfield(registration.lifetime,sizeof registration.lifetime)||strcmp(registration.lifetime,lifetime)||!field(registration.basename,sizeof registration.basename)||!decimal(registration.dev,sizeof registration.dev,&dev)||!decimal(registration.ino,sizeof registration.ino,&ino))return -1;
  char name[80];
  if(snprintf(name,sizeof name,"terminal-%s.slot",registration.epoch)>=(int)sizeof name||strcmp(name,registration.basename))return -1;
  slot=openat(dirfd,name,O_RDWR|O_NOFOLLOW|O_CLOEXEC);
  if(slot<0||!private_regular(slot))return -1;
  struct stat s;
  if(fstat(slot,&s)||(uint64_t)s.st_dev!=dev||(uint64_t)s.st_ino!=ino||s.st_size!=0)return -1;
  if(snprintf(epoch_root,sizeof epoch_root,"%s/epoch-%s",transient,registration.epoch)>=(int)sizeof epoch_root)return -1;
  int root=open(epoch_root,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  if(root<0||!private_directory(root)||!local_filesystem(root)){
    if(root>=0)close(root);
    return -1;
  }
  close(root);
  registered=1;
  return emit(OWN_SLOT_ACK,payload,size);
}
static int launch_chrome(const unsigned char *payload,size_t size){
  if(!registered||begun||size!=18||payload[0]>1)return -1;
  char display[17];
  memcpy(display,payload+1,17);
  if(display[16]!=0)return -1;
  if(display[0]){
    if(display[0]!=':')return -1;
    for(size_t i=1;display[i];i++)if((display[i]<'0'||display[i]>'9')&&display[i]!='.')return -1;
  }
  int gate[2];
  if(pipe2(gate,O_CLOEXEC))return -1;
  pid_t pid=fork();
  if(pid<0){
    close(gate[0]);
    close(gate[1]);
    return -1;
  }
  if(pid==0){
    close(gate[1]);
    char go;
    if(read(gate[0],&go,1)!=1||go!=1)_exit(126);
    close(gate[0]);
    char process_path[PATH_MAX+32],cache[PATH_MAX+32],tmp[PATH_MAX+32],profile_arg[PATH_MAX+128],cache_arg[PATH_MAX+128],home_env[PATH_MAX+128],tmp_env[PATH_MAX+128],temp_env[PATH_MAX+128],tmp2_env[PATH_MAX+128],xdg_cache[PATH_MAX+128],xdg_config[PATH_MAX+128],display_env[40];
    snprintf(process_path,sizeof process_path,"%s/process",epoch_root);
    snprintf(cache,sizeof cache,"%s/cache",epoch_root);
    snprintf(tmp,sizeof tmp,"%s/tmp",epoch_root);
    snprintf(profile_arg,sizeof profile_arg,"--user-data-dir=%s",process_path);
    snprintf(cache_arg,sizeof cache_arg,"--disk-cache-dir=%s",cache);
    snprintf(home_env,sizeof home_env,"HOME=%s",process_path);
    snprintf(tmp_env,sizeof tmp_env,"TMPDIR=%s",tmp);
    snprintf(temp_env,sizeof temp_env,"TEMP=%s",tmp);
    snprintf(tmp2_env,sizeof tmp2_env,"TMP=%s",tmp);
    snprintf(xdg_cache,sizeof xdg_cache,"XDG_CACHE_HOME=%s",cache);
    snprintf(xdg_config,sizeof xdg_config,"XDG_CONFIG_HOME=%s",process_path);
    snprintf(display_env,sizeof display_env,"DISPLAY=%s",display);
    char *args[]={
      "owned-chrome",profile_arg,cache_arg,"--remote-debugging-port=0","--remote-debugging-address=127.0.0.1","--no-first-run","--no-default-browser-check","--disable-breakpad",payload[0]?"--headless=new":"about:blank",payload[0]?"about:blank":NULL,NULL
    }
    ;
    char *env[]={
      home_env,tmp_env,temp_env,tmp2_env,xdg_cache,xdg_config,display[0]?display_env:NULL,NULL
    }
    ;
    struct rlimit limit;
    if(getrlimit(RLIMIT_NOFILE,&limit))_exit(126);
    for(rlim_t fd=3;fd<limit.rlim_cur;fd++)if((int)fd!=executable)close((int)fd);
    fexecve(executable,args,env);
    _exit(127);
  }
  close(gate[0]);
  chrome=pid;
  chrome_pidfd=(int)syscall(SYS_pidfd_open,pid,0);
  if(chrome_pidfd<0){
    close(gate[1]);
    begun=1;
    start_stop();
    return -1;
  }
  begun=1;
  char go=1;
  if(write_all(gate[1],&go,1)){
    close(gate[1]);
    start_stop();
    return -1;
  }
  close(gate[1]);
  char value[24];
  memset(value,0,sizeof value);
  snprintf(value,sizeof value,"%ld",(long)chrome);
  return emit(OWN_STARTED,value,sizeof value);
}
static int command(unsigned type,const unsigned char *payload,size_t size){
  if(type==OWN_REGISTER)return register_slot(payload,size);
  if(type==OWN_BEGIN)return launch_chrome(payload,size);
  if(type==OWN_EXPIRY){
    if(!begun||stopping||size!=112)return -1;
    char ex[24],hard[24];
    memcpy(ex,payload,24);
    memcpy(hard,payload+24,24);
    uint64_t e,h;
    if(!decimal(ex,sizeof ex,&e)||!decimal(hard,sizeof hard,&h)||!e||h<e||h-e>7200000u||(expiry&&e>expiry)||(hard_deadline&&h>hard_deadline))return -1;
    char binding[65];
    memcpy(binding,payload+48,64);
    binding[64]=0;
    if(!hexfield(binding,sizeof binding))return -1;
    uint64_t wall=now_ms(),mono=monotonic_ms();
    hard_monotonic=own_shorten_cap(hard_monotonic,h,wall,mono);
    expiry=e;
    hard_deadline=h;
    return emit(OWN_EXPIRY_ACK,payload,size);
  }
  if(type==OWN_STOP){
    if(!registered||size)return -1;
    start_stop();
    return 0;
  }
  if(type==OWN_PURGE){
    if(!committed||size)return -1;
    close(slot);
    slot=-1;
    if(chrome_pidfd>=0)close(chrome_pidfd);
    chrome_pidfd=-1;
    chrome=-1;
    registered=begun=stopping=committed=failed_sent=late=0,authority_lost=0;
    expiry=hard_deadline=hard_monotonic=stop_deadline=0;
    return emit(OWN_PURGED,NULL,0);
  }
  if(type==OWN_CLOSE){
    if(registered||begun||size)return -1;
    emit(OWN_CLOSED,NULL,0);
    return 1;
  }
  return -1;
}
static int receive(void){
  ssize_t n=read(ipc,input+input_size,sizeof input-input_size);
  if(n==0){
    eof_seen=1;
    start_stop();
    return 0;
  }
  if(n<0)return errno==EAGAIN||errno==EINTR?0:-1;
  input_size+=(size_t)n;
  while(input_size>=OWN_HEADER){
    uint32_t words[4];
    memcpy(words,input,sizeof words);
    uint32_t magic=ntohl(words[0]),vt=ntohl(words[1]),size=ntohl(words[2]),seq=ntohl(words[3]);
    if(magic!=OWN_MAGIC||(vt>>16)!=OWN_PROTOCOL||size>OWN_MAX_PAYLOAD||seq!=incoming+1)return -1;
    if(input_size<OWN_HEADER+size)break;
    incoming=seq;
    int result=command(vt&65535,input+OWN_HEADER,size);
    if(result)return result;
    memmove(input,input+OWN_HEADER+size,input_size-OWN_HEADER-size);
    input_size-=OWN_HEADER+size;
  }
  return input_size==sizeof input?-1:0;
}
int main(int argc,char **argv){
  if(argc!=6||strcmp(argv[1],"--guard")||argv[2][0]!='/'||argv[3][0]!='/'||strlen(argv[4])!=64)return 70;
  identity=argv[2];
  transient=argv[3];
  lifetime=argv[4];
  char *end;
  errno=0;
  stop_budget=strtoull(argv[5],&end,10);
  if(errno||*end||stop_budget<100||stop_budget>120000)return 70;
  signal(SIGPIPE,SIG_IGN);
  if(fcntl(ipc,F_SETFL,fcntl(ipc,F_GETFL)|O_NONBLOCK)<0||fcntl(executable,F_SETFD,FD_CLOEXEC)<0||acquire_guard()||initialize())return 71;
  if(fstat(guard,&guard_identity)||fstat(dirfd,&directory_identity))return 72;
  char ready_payload[160]={0};memcpy(ready_payload,lifetime,64);
  snprintf(ready_payload+64,24,"%llu",(unsigned long long)guard_identity.st_dev);
  snprintf(ready_payload+88,24,"%llu",(unsigned long long)guard_identity.st_ino);
  snprintf(ready_payload+112,24,"%llu",(unsigned long long)directory_identity.st_dev);
  snprintf(ready_payload+136,24,"%llu",(unsigned long long)directory_identity.st_ino);
  if(emit(OWN_GUARD_READY,ready_payload,sizeof ready_payload))return 72;
  for(;;){
    uint64_t n=monotonic_ms();
    if(hard_deadline)hard_monotonic=own_shorten_cap(hard_monotonic,hard_deadline,now_ms(),n);
    if(!guard_valid()){authority_lost=1;failure();start_stop();}
    if(begun&&hard_deadline&&!stopping&&(own_within_budget(hard_monotonic,n,stop_budget)||own_within_budget(hard_deadline,now_ms(),stop_budget)))start_stop();
    if(stopping){
      refresh_stop_deadline();
      int empty=reap();
      if(empty<0){
        authority_lost=1;
        failure();
      }
      else if(empty==1){
        refresh_stop_deadline();
        if(registered&&!committed&&!authority_lost&&terminal())failure();
        if(eof_seen)return committed||!registered?0:73;
      }
      else{
        pid_t children[4096];
        size_t count;
        if(!read_children(children,&count)){
          for(size_t i=0;i<count;i++){
            refresh_stop_deadline();
            int sig=own_escalate(stop_deadline,hard_monotonic,hard_deadline,now_ms(),monotonic_ms(),stop_budget)?SIGKILL:SIGTERM;
            if(signal_child(children[i],sig)){authority_lost=1;failure();}
          }
        }
        refresh_stop_deadline();
        if(own_limit_reached(stop_deadline,hard_monotonic,hard_deadline,now_ms(),monotonic_ms())){
          late=1;
          failure();
        }
      }
    }
    if(eof_seen&&!begun&&!registered)return 0;
    if(eof_seen){poll(NULL,0,20);continue;}
    struct pollfd p={
      .fd=ipc,.events=POLLIN|POLLHUP
    }
    ;
    int ready=poll(&p,1,20);
    if(ready<0&&errno!=EINTR){
      eof_seen=1;
      start_stop();
    }
    if(ready>0&&(p.revents&(POLLERR|POLLNVAL))){
      eof_seen=1;
      start_stop();
    }
    if(ready>0&&(p.revents&(POLLIN|POLLHUP))){
      int result=receive();
      if(result==1)return 0;
      if(result<0){
        failure();
        eof_seen=1;
        start_stop();
      }
    }
  }
}
#else
/* Unsupported targets compile only to an explicit refusal; never a producer. */
int main(void){
  return 78;
}
#endif
