// 최대공약수와 최소공배수 함수 모음 (이 데모를 위해 작성한 샘플 코드)
#include <numeric>
#include <vector>

// 유클리드 호제법: 나머지가 0이 될 때까지 (a, b)를 (b, a % b)로 바꾼다.
long long gcd_ll(long long a, long long b) {
    while (b != 0) {
        long long r = a % b;
        a = b;
        b = r;
    }
    return a < 0 ? -a : a;
}

// 곱하기 전에 나눈다. a / gcd(a, b) * b는 중간값이 최종 결과보다 커지지 않는다.
long long lcm_ll(long long a, long long b) {
    if (a == 0 || b == 0) return 0;
    return a / gcd_ll(a, b) * b;
}

// 여러 수의 최소공배수는 두 수씩 차례로 접어서 구한다.
long long lcm_all(const std::vector<long long>& xs) {
    long long acc = 1;
    for (long long x : xs) acc = lcm_ll(acc, x);
    return acc;
}

// C++17부터는 numeric 헤더의 std::gcd와 std::lcm을 그대로 쓸 수 있다.
long long lcm_std(long long a, long long b) {
    return std::lcm(a, b);
}
