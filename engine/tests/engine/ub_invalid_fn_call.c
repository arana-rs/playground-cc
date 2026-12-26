int target(int x) {
  return x + 1;
}

int main(void) {
  int (*fp)(int) = target;
  unsigned char *b = (unsigned char *)&fp;
  b[0] = 0;
  return fp(1);
}
